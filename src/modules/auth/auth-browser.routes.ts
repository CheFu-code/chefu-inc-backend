import { BadRequestException, Body, Delete, ForbiddenException, Get, Header, HttpCode, HttpException, Post, Req, Res, UnauthorizedException, UseGuards } from '@nestjs/common';
import { Request, Response } from 'express';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { hashForAudit } from '../../common/security-audit';
import { AuthSessionRoutes } from './auth-session.routes';
import { TRUSTED_DEVICE_COOKIE_NAME } from './auth.controller.base';
import { AuthGuard } from './auth.guard';
import { AuthenticatedUser } from './authenticated-user';
import { trustedBrowserStatus } from './trusted-browser-status';
import { parseDeviceToken, requestDeviceToken } from './trusted-device-token';
import { TrustedDeviceService } from './trusted-device.service';
import { ACCOUNT_DELETION_CHALLENGE_COOKIE_NAME, ACCOUNT_DELETION_CODE_TTL_MS, ACCOUNT_DELETION_MAX_EMAILS_PER_DAY, ACCOUNT_DELETION_PROOF_TTL_MS, ACCOUNT_DELETION_SEND_COOLDOWNS_MS } from './auth-security.routes.shared';
export abstract class AuthBrowserRoutes extends AuthSessionRoutes {
    @Post('trusted-devices/status')
    @HttpCode(200)
    @Header('Cache-Control', 'private, no-store')
    @Header('Vary', 'Cookie')
    async getTrustedBrowserStatus(
    @Req()
    request: Request,
    @Body()
    body: {
        email?: unknown;
    } | null,
    @Res({ passthrough: true })
    response: Response) {
        try {
            return await trustedBrowserStatus(this.firebaseAdmin, request, TRUSTED_DEVICE_COOKIE_NAME, body?.email);
        }
        catch (error) {
            if (!(error instanceof HttpException) || error.getStatus() !== 429)
                throw error;
            const payload = error.getResponse() as {
                retryAfterSeconds: number;
            };
            response.setHeader('Retry-After', String(payload.retryAfterSeconds));
            response.status(429);
            // Expected throttling must not flood the global error/Sentry logs.
            return { trusted: false, retryAfterSeconds: payload.retryAfterSeconds };
        }
    }
    @Get('security')
    @UseGuards(AuthGuard)
    async getSecuritySummary(
    @Req()
    request: Request & {
        user?: AuthenticatedUser;
    }) {
        return this.mfaBackupCodes.securitySummary({
            email: request.user?.email,
            uid: request.user?.uid,
        });
    }
    @Get('trusted-devices')
    @UseGuards(AuthGuard)
    @Header('Cache-Control', 'private, no-store')
    async listTrustedDevices(
    @Req()
    request: Request & {
        user?: AuthenticatedUser;
    }) {
        const uid = request.user?.uid;
        if (!uid)
            throw new UnauthorizedException('Authentication required.');
        return new TrustedDeviceService(this.firebaseAdmin).list(uid, request);
    }
    @Delete('trusted-devices')
    @UseGuards(AuthGuard)
    @HttpCode(200)
    async revokeTrustedDevices(
    @Req()
    request: Request & {
        user?: AuthenticatedUser;
    },
    @Res({ passthrough: true })
    response: Response,
    @Body()
    body: {
        deviceId?: string;
        all?: boolean;
        reauthToken?: string;
    }) {
        const uid = request.user?.uid;
        if (!uid)
            throw new UnauthorizedException('Authentication required.');
        await this.getReauthenticationSession(body.reauthToken, uid);
        const service = new TrustedDeviceService(this.firebaseAdmin);
        const revoked = await service.revoke(uid, body.deviceId, body.all === true);
        const current = parseDeviceToken(requestDeviceToken(request));
        if (body.all === true || current?.id === body.deviceId)
            service.clearCookie(response);
        return { revoked };
    }
    @Post('account-deletion/email-challenge')
    @UseGuards(AuthGuard)
    @HttpCode(200)
    async sendAccountDeletionEmailCode(
    @Req()
    request: Request & {
        user?: AuthenticatedUser;
        cookies?: Record<string, string>;
    },
    @Res({ passthrough: true })
    response: Response,
    @Body()
    body: {
        reauthToken?: string;
        acknowledged?: boolean;
    }) {
        const user = request.user;
        if (!user?.uid || !user.email)
            throw new UnauthorizedException('Authentication required.');
        if (body.acknowledged !== true) {
            throw new BadRequestException('Acknowledge the account deletion consequences first.');
        }
        const authUser = await this.firebaseAdmin.auth().getUser(user.uid);
        if ((authUser.multiFactor?.enrolledFactors.length || 0) > 0) {
            throw new ForbiddenException('Use your authenticator code to confirm account deletion.');
        }
        let verifiedReauthTokenHash = '';
        if (body.reauthToken) {
            const reauth = await this.getReauthenticationSession(body.reauthToken, user.uid);
            const decoded = await this.firebaseAdmin.auth().verifyIdToken(reauth.idToken, true);
            if (decoded.uid !== user.uid ||
                decoded.email?.toLowerCase() !== user.email.toLowerCase()) {
                throw new UnauthorizedException('Confirm your sign-in again before deleting your account.');
            }
            verifiedReauthTokenHash = createHash('sha256')
                .update(body.reauthToken)
                .digest('hex');
        }
        await this.enforceAuthRateLimit(user.email, this.getClientIp(request) || 'unknown', 5);
        const now = Date.now();
        const code = String(randomInt(100000, 1000000));
        const existingChallengeToken = request.cookies?.[ACCOUNT_DELETION_CHALLENGE_COOKIE_NAME];
        const generatedChallengeToken = typeof existingChallengeToken === 'string' && existingChallengeToken.length >= 32
            ? existingChallengeToken
            : randomBytes(32).toString('base64url');
        const generatedChallengeTokenHash = createHash('sha256')
            .update(generatedChallengeToken)
            .digest('hex');
        const db = this.firebaseAdmin.db();
        const challengeRef = db.collection('auth_account_deletion_challenges').doc(user.uid);
        const sendLimitRef = db.collection('auth_account_deletion_send_limits').doc(user.uid);
        const sendResult = await db.runTransaction(async (transaction) => {
            const challengeSnapshot = await transaction.get(challengeRef);
            const limitSnapshot = await transaction.get(sendLimitRef);
            const currentChallenge = challengeSnapshot.data() as {
                challengeTokenHash?: string;
                emailHash?: string;
                passwordVerifiedAt?: number;
                proofExpiresAt?: Timestamp;
            } | undefined;
            const passwordVerifiedAt = Number(currentChallenge?.passwordVerifiedAt);
            const hasActiveProof = typeof existingChallengeToken === 'string' &&
                existingChallengeToken.length >= 32 &&
                currentChallenge?.challengeTokenHash === generatedChallengeTokenHash &&
                currentChallenge.emailHash === hashForAudit(user.email) &&
                Number.isFinite(passwordVerifiedAt) &&
                now - passwordVerifiedAt <= ACCOUNT_DELETION_PROOF_TTL_MS &&
                this.timestampToMillis(currentChallenge.proofExpiresAt) > now;
            if (!hasActiveProof && !verifiedReauthTokenHash) {
                throw new UnauthorizedException('Confirm your password again before requesting a code.');
            }
            const proofExpiresAt = hasActiveProof
                ? currentChallenge?.proofExpiresAt
                : Timestamp.fromMillis(now + ACCOUNT_DELETION_PROOF_TTL_MS);
            const verifiedAt = hasActiveProof
                ? currentChallenge?.passwordVerifiedAt
                : now;
            const limit = limitSnapshot.data() as {
                sentAtMs?: number[];
            } | undefined;
            const recentSends = (Array.isArray(limit?.sentAtMs) ? limit.sentAtMs : [])
                .filter(sentAt => Number.isFinite(sentAt) && sentAt > now - 24 * 60 * 60000)
                .sort((left, right) => left - right);
            if (recentSends.length >= ACCOUNT_DELETION_MAX_EMAILS_PER_DAY) {
                const retryAfterSeconds = Math.max(1, Math.ceil((recentSends[0] + 24 * 60 * 60000 - now) / 1000));
                throw new HttpException({
                    statusCode: 429,
                    message: 'Daily account-deletion code limit reached. Please try again later.',
                    retryAfterSeconds,
                    resendsRemaining: 0,
                }, 429);
            }
            const requiredCooldownMs = ACCOUNT_DELETION_SEND_COOLDOWNS_MS[recentSends.length];
            const retryAfterMs = recentSends.length
                ? recentSends[recentSends.length - 1] + requiredCooldownMs - now
                : 0;
            if (retryAfterMs > 0) {
                throw new HttpException({
                    statusCode: 429,
                    message: 'Please wait before requesting another account-deletion code.',
                    retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
                    resendsRemaining: Math.max(0, 3 - Math.max(0, recentSends.length - 1)),
                }, 429);
            }
            transaction.set(challengeRef, {
                uid: user.uid,
                codeHash: this.trustedDeviceCodeHash(user.uid, code),
                challengeTokenHash: generatedChallengeTokenHash,
                passwordVerifiedAt: verifiedAt,
                emailHash: hashForAudit(user.email),
                proofExpiresAt,
                attempts: 0,
                expiresAt: Timestamp.fromMillis(now + ACCOUNT_DELETION_CODE_TTL_MS),
                createdAt: FieldValue.serverTimestamp(),
            });
            const updatedSends = [...recentSends, now];
            transaction.set(sendLimitRef, {
                sentAtMs: updatedSends,
                expiresAt: Timestamp.fromMillis(now + 24 * 60 * 60000),
            });
            return {
                cooldownSeconds: ACCOUNT_DELETION_SEND_COOLDOWNS_MS[updatedSends.length] === undefined
                    ? 0
                    : ACCOUNT_DELETION_SEND_COOLDOWNS_MS[updatedSends.length] / 1000,
                resendsRemaining: Math.max(0, 3 - Math.max(0, updatedSends.length - 1)),
            };
        });
        await this.resendService.sendEmailVerification({
            email: user.email,
            userName: authUser.displayName || '',
            code,
            expiresIn: '10 minutes',
            appName: 'Chefu Technologies account deletion',
        });
        response.cookie(ACCOUNT_DELETION_CHALLENGE_COOKIE_NAME, generatedChallengeToken, {
            ...this.getCookieOptions(),
            maxAge: ACCOUNT_DELETION_PROOF_TTL_MS,
        });
        return { sent: true, expiresInSeconds: ACCOUNT_DELETION_CODE_TTL_MS / 1000, ...sendResult };
    }
    protected async clearAccountDeletionDocuments(uid: string) {
        const db = this.firebaseAdmin.db();
        const [trustedDevices, passkeys, reauthenticationSessions,] = await Promise.all([
            db.collection('auth_trusted_devices').where('uid', '==', uid).get(),
            db.collection('passkey_credentials').where('uid', '==', uid).get(),
            db.collection('auth_reauthentication_sessions').where('uid', '==', uid).get(),
        ]);
        const documents = [
            ...trustedDevices.docs,
            ...passkeys.docs,
            ...reauthenticationSessions.docs,
        ];
        for (let offset = 0; offset < documents.length; offset += 400) {
            const batch = db.batch();
            for (const document of documents.slice(offset, offset + 400)) {
                batch.delete(document.ref);
            }
            await batch.commit();
        }
        await Promise.all([
            db.collection('auth_account_deletion_challenges').doc(uid).delete(),
            db.collection('auth_account_deletion_send_limits').doc(uid).delete(),
            db.collection('auth_trusted_device_challenges').doc(uid).delete(),
            db.collection('auth_trusted_device_send_limits').doc(uid).delete(),
            db.collection('auth_trusted_device_state').doc(uid).delete(),
            db.collection('phone_verification_challenges').doc(createHash('sha256').update(uid).digest('hex')).delete(),
            db.collection('phone_verification_verified').doc(createHash('sha256').update(uid).digest('hex')).delete(),
        ]);
    }
}
