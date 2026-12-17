import { authUpstreamFetch } from './auth-upstream';
import { openMfaCredential, sealMfaCredential } from './mfa-pending-credential';
import { BadGatewayException, BadRequestException, Body, ForbiddenException, Get, HttpCode, Patch, Post, Req, Res, UnauthorizedException, UseGuards } from '@nestjs/common';
import { Request, Response } from 'express';
import { Timestamp } from 'firebase-admin/firestore';
import { createHash, randomBytes } from 'node:crypto';
import { AuthDeletionRoutes } from './auth-deletion.routes';
import { TRUSTED_DEVICE_CHALLENGE_COOKIE_NAME, TRUSTED_DEVICE_CHALLENGE_TTL_MS } from './auth.controller.base';
import { AuthGuard } from './auth.guard';
import { AuthenticatedUser } from './authenticated-user';
export abstract class AuthFactorRoutes extends AuthDeletionRoutes {
    @Post('trusted-devices/email-resend')
    @UseGuards(AuthGuard)
    @HttpCode(200)
    async resendTrustedDeviceVerificationCode(
    @Req()
    request: Request & {
        user?: AuthenticatedUser;
    },
    @Res({ passthrough: true })
    response: Response) {
        const user = request.user;
        const challengeToken = request.cookies?.[TRUSTED_DEVICE_CHALLENGE_COOKIE_NAME];
        if (!user?.uid || !user.email || typeof challengeToken !== 'string') {
            throw new UnauthorizedException('Request a trusted-device code first.');
        }
        await this.enforceAuthRateLimit(user.email, this.getClientIp(request) || 'unknown', 3);
        const authUser = await this.firebaseAdmin.auth().getUser(user.uid);
        if ((authUser.multiFactor?.enrolledFactors.length || 0) > 0) {
            throw new ForbiddenException('Use your authenticator app to trust a device.');
        }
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
    @Post('security/reauthenticate')
    @UseGuards(AuthGuard)
    @HttpCode(200)
    async reauthenticateAccount(
    @Req()
    request: Request & {
        user?: AuthenticatedUser;
    },
    @Body()
    body: {
        password?: string;
        mfaPendingCredential?: string;
        mfaEnrollmentId?: string;
        verificationCode?: string;
    }) {
        const user = request.user;
        if (!user?.uid || !user.email) {
            throw new UnauthorizedException('Authentication required.');
        }
        await this.enforceAuthRateLimit(user.email, this.getClientIp(request) || 'unknown', 3);
        let idToken = '';
        if (body.mfaPendingCredential) {
            const enrollmentId = String(body.mfaEnrollmentId || '');
            const verificationCode = String(body.verificationCode || '').trim();
            if (!enrollmentId || !/^\d{6}$/.test(verificationCode)) {
                throw new BadRequestException('Enter the 6-digit authenticator code.');
            }
            const response = await authUpstreamFetch(`https://identitytoolkit.googleapis.com/v2/accounts/mfaSignIn:finalize?key=${encodeURIComponent(this.getFirebaseWebApiKey())}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    mfaPendingCredential: openMfaCredential(body.mfaPendingCredential, user.email),
                    mfaEnrollmentId: enrollmentId,
                    totpVerificationInfo: { verificationCode },
                }),
            });
            const result = (await response.json().catch(() => ({}))) as {
                idToken?: string;
            };
            idToken = result.idToken || '';
            if (!response.ok || !idToken) {
                throw new UnauthorizedException('The authenticator code is incorrect or expired.');
            }
        }
        else {
            const password = typeof body.password === 'string' ? body.password : '';
            if (!password || password.length > 4096)
                throw new BadRequestException('Password is required.');
            const response = await authUpstreamFetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(this.getFirebaseWebApiKey())}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    email: user.email,
                    password,
                    returnSecureToken: true,
                }),
            });
            const result = (await response.json().catch(() => ({}))) as {
                idToken?: string;
                mfaPendingCredential?: string;
                mfaInfo?: Array<{
                    mfaEnrollmentId?: string;
                    displayName?: string;
                    totpInfo?: Record<string, unknown>;
                }>;
            };
            if (!response.ok) {
                if (result.mfaPendingCredential) {
                    return {
                        mfaRequired: true,
                        mfaPendingCredential: sealMfaCredential(result.mfaPendingCredential, user.email),
                        mfaInfo: (result.mfaInfo || [])
                            .filter(factor => Boolean(factor.totpInfo))
                            .map(factor => ({
                            mfaEnrollmentId: factor.mfaEnrollmentId || '',
                            displayName: factor.displayName || '',
                        })),
                    };
                }
                throw new UnauthorizedException('The password is incorrect.');
            }
            idToken = result.idToken || '';
            if (!idToken) {
                throw new BadGatewayException('Authentication service returned an invalid response.');
            }
        }
        const decoded = await this.firebaseAdmin.auth().verifyIdToken(idToken, true);
        if (decoded.uid !== user.uid || decoded.email?.toLowerCase() !== user.email.toLowerCase()) {
            throw new UnauthorizedException('Reauthentication did not match the active account.');
        }
        this.assertRecentFirebaseSignIn(decoded.auth_time);
        const currentUser = await this.firebaseAdmin.auth().getUser(user.uid);
        if (currentUser.disabled || ((currentUser.multiFactor?.enrolledFactors.length || 0) > 0 &&
            decoded.firebase?.sign_in_second_factor !== 'totp')) {
            throw new UnauthorizedException('Confirm your authenticator before continuing.');
        }
        const reauthToken = randomBytes(32).toString('base64url');
        const expiresAtMs = Date.now() + 5 * 60000;
        await this.firebaseAdmin.db()
            .collection('auth_reauthentication_sessions')
            .doc(createHash('sha256').update(reauthToken).digest('hex'))
            .create({
            uid: user.uid,
            idToken,
            createdAt: Timestamp.now(),
            expiresAt: Timestamp.fromMillis(expiresAtMs),
        });
        return { mfaRequired: false, reauthToken, expiresInSeconds: 300 };
    }
    @Post('security/totp/setup')
    @UseGuards(AuthGuard)
    @HttpCode(200)
    async startTotpEnrollment(
    @Req()
    request: Request & {
        user?: AuthenticatedUser;
    },
    @Body()
    body: {
        reauthToken?: string;
    }) {
        const user = request.user;
        if (!user?.uid || !user.email)
            throw new UnauthorizedException('Authentication required.');
        const reauth = await this.getReauthenticationSession(body.reauthToken, user.uid);
        const response = await authUpstreamFetch(`https://identitytoolkit.googleapis.com/v2/accounts/mfaEnrollment:start?key=${encodeURIComponent(this.getFirebaseWebApiKey())}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                idToken: reauth.idToken,
                totpEnrollmentInfo: {},
            }),
        });
        const result = (await response.json().catch(() => ({}))) as {
            totpSessionInfo?: {
                sharedSecretKey?: string;
                sessionInfo?: string;
            };
            error?: {
                message?: string;
            };
        };
        const secret = result.totpSessionInfo?.sharedSecretKey;
        const sessionInfo = result.totpSessionInfo?.sessionInfo;
        if (!response.ok || !secret || !sessionInfo) {
            throw new BadGatewayException(result.error?.message || 'Unable to start authenticator setup.');
        }
        const setupId = randomBytes(24).toString('base64url');
        await this.firebaseAdmin.db()
            .collection('auth_totp_setups')
            .doc(createHash('sha256').update(setupId).digest('hex'))
            .create({
            uid: user.uid,
            sessionInfo,
            reauthTokenHash: createHash('sha256').update(body.reauthToken || '').digest('hex'),
            expiresAt: Timestamp.fromMillis(Date.now() + 5 * 60000),
        });
        const issuer = 'Chefu Technologies';
        const label = `${issuer}:${user.email}`;
        const otpauthUrl = `otpauth://totp/${encodeURIComponent(label)}?secret=${encodeURIComponent(secret)}` +
            `&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
        return { setupId, secret, otpauthUrl, expiresInSeconds: 300 };
    }
    @Post('security/totp/verify')
    @UseGuards(AuthGuard)
    @HttpCode(200)
    async verifyTotpEnrollment(
    @Req()
    request: Request & {
        user?: AuthenticatedUser;
    },
    @Body()
    body: {
        setupId?: string;
        reauthToken?: string;
        verificationCode?: string;
    }) {
        const user = request.user;
        if (!user?.uid)
            throw new UnauthorizedException('Authentication required.');
        const reauth = await this.getReauthenticationSession(body.reauthToken, user.uid);
        const setupId = String(body.setupId || '');
        const verificationCode = String(body.verificationCode || '').trim();
        if (!setupId || !/^\d{6}$/.test(verificationCode)) {
            throw new BadRequestException('Enter the 6-digit authenticator code.');
        }
        const setupRef = this.firebaseAdmin.db().collection('auth_totp_setups')
            .doc(createHash('sha256').update(setupId).digest('hex'));
        const setupSnapshot = await setupRef.get();
        const setup = setupSnapshot.data() as {
            uid?: string;
            sessionInfo?: string;
            reauthTokenHash?: string;
            expiresAt?: Timestamp;
        } | undefined;
        if (!setupSnapshot.exists ||
            setup?.uid !== user.uid ||
            (setup.expiresAt?.toMillis() || 0) <= Date.now() ||
            setup.reauthTokenHash !== createHash('sha256').update(body.reauthToken || '').digest('hex')) {
            throw new BadRequestException('Authenticator setup expired. Start again.');
        }
        const response = await authUpstreamFetch(`https://identitytoolkit.googleapis.com/v2/accounts/mfaEnrollment:finalize?key=${encodeURIComponent(this.getFirebaseWebApiKey())}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                idToken: reauth.idToken,
                displayName: 'My Account TOTP',
                totpVerificationInfo: {
                    sessionInfo: setup.sessionInfo,
                    verificationCode,
                },
            }),
        });
        const result = (await response.json().catch(() => ({}))) as {
            error?: {
                message?: string;
            };
        };
        if (!response.ok) {
            throw new BadRequestException(result.error?.message || 'The authenticator code is incorrect or expired.');
        }
        await setupRef.delete();
        await this.revokeTrustedAuthDevices(user.uid);
        await this.recordAccountSecurityActivity(user.uid, user.email || '', 'mfa_enabled');
        return this.mfaBackupCodes.securitySummary({ email: user.email, uid: user.uid });
    }
    @Post('security/totp/disable')
    @UseGuards(AuthGuard)
    @HttpCode(200)
    async disableTotp(
    @Req()
    request: Request & {
        user?: AuthenticatedUser;
    },
    @Body()
    body: {
        reauthToken?: string;
        factorUid?: string;
    }) {
        const user = request.user;
        if (!user?.uid || !body.factorUid) {
            throw new BadRequestException('Authenticator factor is required.');
        }
        const reauth = await this.getReauthenticationSession(body.reauthToken, user.uid);
        const response = await authUpstreamFetch(`https://identitytoolkit.googleapis.com/v2/accounts/mfaEnrollment:withdraw?key=${encodeURIComponent(this.getFirebaseWebApiKey())}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                idToken: reauth.idToken,
                mfaEnrollmentId: body.factorUid,
            }),
        });
        const result = (await response.json().catch(() => ({}))) as {
            error?: {
                message?: string;
            };
        };
        if (!response.ok) {
            throw new BadRequestException(result.error?.message || 'Unable to disable 2FA.');
        }
        await this.revokeCredentialSessions(user.uid, user.email, 'mfa_disabled');
        await this.recordAccountSecurityActivity(user.uid, user.email || '', 'mfa_disabled');
        return this.mfaBackupCodes.securitySummary({ email: user.email, uid: user.uid });
    }
    @Patch('security/password')
    @UseGuards(AuthGuard)
    async changePassword(
    @Req()
    request: Request & {
        user?: AuthenticatedUser;
    },
    @Body()
    body: {
        reauthToken?: string;
        newPassword?: string;
    }) {
        const user = request.user;
        const newPassword = String(body.newPassword || '');
        if (!user?.uid || newPassword.length < 8 || newPassword.length > 128) {
            throw new BadRequestException('Password must be between 8 and 128 characters.');
        }
        await this.getReauthenticationSession(body.reauthToken, user.uid);
        await this.firebaseAdmin.auth().updateUser(user.uid, { password: newPassword });
        await this.revokeCredentialSessions(user.uid, user.email, 'password_changed');
        await this.recordAccountSecurityActivity(user.uid, user.email || '', 'password_changed');
        return { ok: true };
    }
    @Post('security/email-verification')
    @UseGuards(AuthGuard)
    @HttpCode(200)
    async sendAccountEmailVerification(
    @Req()
    request: Request & {
        user?: AuthenticatedUser;
    }) {
        const user = request.user;
        if (!user?.uid || !user.email)
            throw new UnauthorizedException('Authentication required.');
        const authUser = await this.firebaseAdmin.auth().getUser(user.uid);
        if (authUser.emailVerified)
            return { sent: false, verified: true };
        const verificationUrl = await this.firebaseAdmin.auth()
            .generateEmailVerificationLink(user.email);
        await this.resendService.sendAccountEmailVerification({
            email: user.email,
            userName: authUser.displayName || user.email.split('@')[0],
            verificationUrl,
        });
        await this.recordAccountSecurityActivity(user.uid, user.email, 'verification_email_sent');
        return { sent: true, verified: false };
    }
    @Get('activity')
    @UseGuards(AuthGuard)
    async getAccountActivity(
    @Req()
    request: Request & {
        user?: AuthenticatedUser;
    }) {
        const user = request.user;
        if (!user?.email || !user.uid) {
            throw new UnauthorizedException('Authenticated user missing from request.');
        }
        return this.securityEvents.listAccountActivity(user.email, user.uid);
    }
}
