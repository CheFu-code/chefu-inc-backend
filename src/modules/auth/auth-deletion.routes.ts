import { BadRequestException, Body, Delete, ForbiddenException, HttpCode, InternalServerErrorException, Post, Req, Res, UnauthorizedException, UseGuards } from '@nestjs/common';
import { Request, Response } from 'express';
import { clearDeviceCookie } from './trusted-device-token';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { createHash, timingSafeEqual } from 'node:crypto';
import { hashForAudit } from '../../common/security-audit';
import { AuthBrowserRoutes } from './auth-browser.routes';
import { ACCOUNT_DELETION_CHALLENGE_COOKIE_NAME, ACCOUNT_DELETION_PROOF_TTL_MS } from './auth-security.routes.shared';
import { TRUSTED_DEVICE_CHALLENGE_COOKIE_NAME, TRUSTED_DEVICE_CHALLENGE_TTL_MS, TRUSTED_DEVICE_CODE_MAX_ATTEMPTS, TRUSTED_DEVICE_COOKIE_NAME } from './auth.controller.base';
import { AuthGuard } from './auth.guard';
import { AuthenticatedUser } from './authenticated-user';
import { SESSION_COOKIE_NAME, SESSION_META_COOKIE_NAME } from './session.constants';
export abstract class AuthDeletionRoutes extends AuthBrowserRoutes {
    @Delete('account')
    @UseGuards(AuthGuard)
    @HttpCode(200)
    async deleteSharedAccount(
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
        emailCode?: string;
        acknowledged?: boolean;
    }) {
        const user = request.user;
        if (!user?.uid || !user.email)
            throw new UnauthorizedException('Authentication required.');
        await this.assertRecentPrimarySession(user.uid, request);
        if (body.acknowledged !== true) {
            throw new BadRequestException('Acknowledge the account deletion consequences first.');
        }
        const authUser = await this.firebaseAdmin.auth().getUser(user.uid);
        const hasMfa = (authUser.multiFactor?.enrolledFactors.length || 0) > 0;
        if (hasMfa) {
            const reauth = await this.getReauthenticationSession(body.reauthToken, user.uid);
            const decoded = await this.firebaseAdmin.auth().verifyIdToken(reauth.idToken, true);
            if (decoded.uid !== user.uid ||
                decoded.email?.toLowerCase() !== user.email.toLowerCase()) {
                throw new UnauthorizedException('Confirm your sign-in again before deleting your account.');
            }
            if (decoded.firebase?.sign_in_second_factor !== 'totp') {
                throw new UnauthorizedException('Complete authenticator verification before deleting your account.');
            }
        }
        else {
            const code = String(body.emailCode || '').trim();
            if (!/^\d{6}$/.test(code)) {
                throw new BadRequestException('Enter the 6-digit email code to delete your account.');
            }
            const challengeRef = this.firebaseAdmin.db()
                .collection('auth_account_deletion_challenges')
                .doc(user.uid);
            const challengeToken = request.cookies?.[ACCOUNT_DELETION_CHALLENGE_COOKIE_NAME];
            if (typeof challengeToken !== 'string' || challengeToken.length < 32) {
                throw new UnauthorizedException('Request a new account-deletion code and try again.');
            }
            const challengeTokenHash = createHash('sha256').update(challengeToken).digest('hex');
            const suppliedCodeHash = this.trustedDeviceCodeHash(user.uid, code);
            const accepted = await this.firebaseAdmin.db().runTransaction(async (transaction) => {
                const snapshot = await transaction.get(challengeRef);
                const challenge = snapshot.data() as {
                    uid?: string;
                    codeHash?: string;
                    challengeTokenHash?: string;
                    emailHash?: string;
                    passwordVerifiedAt?: number;
                    proofExpiresAt?: Timestamp;
                    attempts?: number;
                    expiresAt?: Timestamp;
                } | undefined;
                if (!snapshot.exists ||
                    challenge?.uid !== user.uid ||
                    challenge.challengeTokenHash !== challengeTokenHash ||
                    challenge.emailHash !== hashForAudit(user.email) ||
                    !Number.isFinite(challenge.passwordVerifiedAt) ||
                    Date.now() - Number(challenge.passwordVerifiedAt) > ACCOUNT_DELETION_PROOF_TTL_MS ||
                    this.timestampToMillis(challenge.proofExpiresAt) <= Date.now() ||
                    this.timestampToMillis(challenge.expiresAt) <= Date.now() ||
                    Number(challenge.attempts || 0) >= TRUSTED_DEVICE_CODE_MAX_ATTEMPTS) {
                    throw new BadRequestException('This code expired. Request a new one.');
                }
                const expected = Buffer.from(challenge.codeHash || '');
                const supplied = Buffer.from(suppliedCodeHash);
                const matches = expected.length === supplied.length && timingSafeEqual(expected, supplied);
                if (!matches) {
                    transaction.update(challengeRef, {
                        attempts: FieldValue.increment(1),
                        updatedAt: FieldValue.serverTimestamp(),
                    });
                    return false;
                }
                transaction.delete(challengeRef);
                return true;
            });
            if (!accepted)
                throw new UnauthorizedException('The email code is incorrect.');
        }
        const db = this.firebaseAdmin.db();
        await this.firebaseAdmin.auth().revokeRefreshTokens(user.uid);
        await this.securityEvents.publishSubjectRevocation({
            actor: user.uid,
            email: user.email,
            reason: 'account_deletion',
            uid: user.uid,
        });
        await this.firebaseAdmin.auth().deleteUser(user.uid);
        try {
            await Promise.all([
                this.clearAccountDeletionDocuments(user.uid),
                db.collection('users').doc(user.email.toLowerCase()).set({
                    accountStatus: 'deleted',
                    accountDeletedAt: FieldValue.serverTimestamp(),
                    roles: [],
                    uid: FieldValue.delete(),
                    email: FieldValue.delete(),
                    fullname: FieldValue.delete(),
                    firstName: FieldValue.delete(),
                    lastName: FieldValue.delete(),
                    phone: FieldValue.delete(),
                    phoneNumber: FieldValue.delete(),
                    phoneVerifiedAt: FieldValue.delete(),
                    phoneVerifiedFor: FieldValue.delete(),
                    phoneContactSchemaVersion: FieldValue.delete(),
                    phoneMigrationConflict: FieldValue.delete(),
                    website: FieldValue.delete(),
                    location: FieldValue.delete(),
                    profilePicture: FieldValue.delete(),
                    avatarUrl: FieldValue.delete(),
                    profilePictureSource: FieldValue.delete(),
                    profilePictureUpdatedAt: FieldValue.delete(),
                    bio: FieldValue.delete(),
                    country: FieldValue.delete(),
                    countryCode: FieldValue.delete(),
                    countryName: FieldValue.delete(),
                    addressStreet: FieldValue.delete(),
                    addressCity: FieldValue.delete(),
                    addressPostalCode: FieldValue.delete(),
                    storeName: FieldValue.delete(),
                    storeDescription: FieldValue.delete(),
                    detectedCountryCode: FieldValue.delete(),
                    detectedCountrySource: FieldValue.delete(),
                    detectedCountryUpdatedAt: FieldValue.delete(),
                    lastLoginAt: FieldValue.delete(),
                    language: FieldValue.delete(),
                    privacy: FieldValue.delete(),
                    onboardingComplete: FieldValue.delete(),
                    appGuideComplete: FieldValue.delete(),
                    emailPreferences: FieldValue.delete(),
                    apps: FieldValue.delete(),
                    mfaBackupCodes: FieldValue.delete(),
                    securityEmailsEnabled: FieldValue.delete(),
                    updatedAt: FieldValue.serverTimestamp(),
                }, { merge: true }),
            ]);
        }
        catch (error) {
            this.logger.error(JSON.stringify({
                event: 'account_deletion_cleanup_failed',
                uidHash: hashForAudit(user.uid),
                emailHash: hashForAudit(user.email),
                reason: error instanceof Error ? error.message : 'unknown',
            }), error instanceof Error ? error.stack : undefined);
            throw new InternalServerErrorException('Your shared sign-in was deleted, but some account security data could not be cleared. Contact support.');
        }
        for (const options of this.getClearCookieOptionsList()) {
            response.clearCookie(SESSION_COOKIE_NAME, options);
            response.clearCookie(SESSION_META_COOKIE_NAME, options);
            response.clearCookie(TRUSTED_DEVICE_COOKIE_NAME, options);
            response.clearCookie(TRUSTED_DEVICE_CHALLENGE_COOKIE_NAME, options);
            response.clearCookie(ACCOUNT_DELETION_CHALLENGE_COOKIE_NAME, options);
        }
        clearDeviceCookie(response);
        this.logger.warn(JSON.stringify({
            event: 'shared_account_deleted',
            uidHash: hashForAudit(user.uid),
            emailHash: hashForAudit(user.email),
        }));
        let confirmationEmailSent = false;
        try {
            await this.resendService.sendAccountDeletionConfirmation({
                email: user.email,
                userName: authUser.displayName || user.email.split('@')[0],
                deletedAt: new Date(),
            });
            confirmationEmailSent = true;
        }
        catch (error) {
            this.logger.error(JSON.stringify({
                event: 'account_deletion_confirmation_failed',
                uidHash: hashForAudit(user.uid),
                emailHash: hashForAudit(user.email),
                errorName: error instanceof Error ? error.name : 'unknown',
            }));
        }
        return { deleted: true, confirmationEmailSent };
    }
    @Post('trusted-devices/email-challenge')
    @UseGuards(AuthGuard)
    @HttpCode(200)
    async sendTrustedDeviceVerificationCode(
    @Req()
    request: Request & {
        user?: AuthenticatedUser;
    },
    @Res({ passthrough: true })
    response: Response) {
        const user = request.user;
        if (!user?.uid || !user.email)
            throw new UnauthorizedException('Authentication required.');
        const authUser = await this.firebaseAdmin.auth().getUser(user.uid);
        if (!authUser.emailVerified) {
            throw new ForbiddenException('Verify your email before trusting a device.');
        }
        if ((authUser.multiFactor?.enrolledFactors.length || 0) > 0) {
            throw new ForbiddenException('Use your authenticator app to trust a device.');
        }
        await this.enforceAuthRateLimit(user.email, this.getClientIp(request) || 'unknown', 3);
        const sendResult = await this.issueTrustedDeviceEmailChallenge({
            uid: user.uid,
            email: user.email,
            userName: authUser.displayName || '',
            request,
            response,
        });
        return {
            sent: true,
            expiresInSeconds: TRUSTED_DEVICE_CHALLENGE_TTL_MS / 1000,
            ...sendResult,
        };
    }
    @Post('trusted-devices/email-verify')
    @UseGuards(AuthGuard)
    @HttpCode(200)
    async verifyTrustedDeviceEmailCode(
    @Req()
    request: Request & {
        user?: AuthenticatedUser;
    },
    @Res({ passthrough: true })
    response: Response,
    @Body()
    body: {
        code?: string;
    }) {
        const uid = request.user?.uid;
        const code = String(body.code || '').trim();
        const challengeToken = request.cookies?.[TRUSTED_DEVICE_CHALLENGE_COOKIE_NAME];
        if (!uid || typeof challengeToken !== 'string' || challengeToken.length < 32) {
            throw new UnauthorizedException('Request a new trusted-device code and try again.');
        }
        if (!/^\d{6}$/.test(code)) {
            throw new BadRequestException('Enter the 6-digit email code.');
        }
        const challengeRef = this.firebaseAdmin.db()
            .collection('auth_trusted_device_challenges')
            .doc(uid);
        const codeHash = this.trustedDeviceCodeHash(uid, code);
        const challengeTokenHash = createHash('sha256')
            .update(challengeToken)
            .digest('hex');
        const accepted = await this.firebaseAdmin.db().runTransaction(async (transaction) => {
            const snapshot = await transaction.get(challengeRef);
            const challenge = snapshot.data() as {
                uid?: string;
                challengeTokenHash?: string;
                codeHash?: string;
                attempts?: number;
                expiresAt?: Timestamp;
            } | undefined;
            if (!snapshot.exists ||
                challenge?.uid !== uid ||
                challenge.challengeTokenHash !== challengeTokenHash ||
                this.timestampToMillis(challenge.expiresAt) <= Date.now() ||
                Number(challenge.attempts || 0) >= TRUSTED_DEVICE_CODE_MAX_ATTEMPTS) {
                throw new BadRequestException('This code expired. Request a new one.');
            }
            const expected = Buffer.from(challenge.codeHash || '');
            const supplied = Buffer.from(codeHash);
            const matches = expected.length === supplied.length && timingSafeEqual(expected, supplied);
            if (!matches) {
                transaction.update(challengeRef, {
                    attempts: FieldValue.increment(1),
                    updatedAt: FieldValue.serverTimestamp(),
                });
                return false;
            }
            transaction.delete(challengeRef);
            return true;
        });
        if (!accepted) {
            throw new UnauthorizedException('The email code is incorrect.');
        }
        await this.assertRecentPrimarySession(uid, request);
        const authUser = await this.firebaseAdmin.auth().getUser(uid);
        if (!authUser.emailVerified) {
            throw new ForbiddenException('Verify your email before trusting a device.');
        }
        if ((authUser.multiFactor?.enrolledFactors.length || 0) > 0) {
            throw new ForbiddenException('Use your authenticator app to trust a device.');
        }
        await this.rememberTrustedAuthDevice({
            uid,
            request,
            response,
            source: 'explicit_choice',
            proof: { uid, factor: 'email_otp', verifiedAt: Date.now() },
        });
        for (const options of this.getClearCookieOptionsList()) {
            response.clearCookie(TRUSTED_DEVICE_CHALLENGE_COOKIE_NAME, options);
        }
        return { trusted: true };
    }
}
