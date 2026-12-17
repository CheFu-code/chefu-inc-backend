import { authUpstreamFetch } from './auth-upstream';
import {
    BadGatewayException,
    BadRequestException,
    Body,
    HttpCode,
    InternalServerErrorException,
    Post,
    Req,
    Res,
    UnauthorizedException
} from '@nestjs/common';
import { Request, Response } from 'express';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { createHash } from 'node:crypto';
import isEmail from 'validator/lib/isEmail';
import { auditRequestContext, hashForAudit } from '../../common/security-audit';
import { AuthSignupVerifyRoutes } from './auth-signup-verify.routes';
import { passwordCredentials } from './password-credentials';
import { openMfaCredential, sealMfaCredential } from './mfa-pending-credential';
import {
    buildDeviceAuthChallenge,
    hashDevicePollSecret,
    isDeviceAuthExpired,
    matchesDevicePollSecret,
    normalizeDeviceCode,
    resolveDeviceAuthPollResult,
} from './device-auth';

export abstract class AuthOnboardingRoutes extends AuthSignupVerifyRoutes {
    @Post('device/start')
    async startDeviceAuth(@Req() request: Request) {
        const challenge = buildDeviceAuthChallenge();

        const deviceKey = `device_auth:${normalizeDeviceCode(challenge.deviceCode)}`;
        const sessionPayload = {
            deviceCode: challenge.deviceCode,
            userCode: challenge.userCode,
            pollSecretHash: hashDevicePollSecret(challenge.pollSecret),
            status: 'pending',
            createdAt: challenge.createdAt,
            expiresAt: challenge.expiresAt,
            verificationUri: challenge.verificationUri,
            intervalSeconds: challenge.intervalSeconds,
        };

        await this.firebaseAdmin.db().collection('device_auth_sessions').doc(deviceKey).set(sessionPayload);

        this.logger.log(
            JSON.stringify({
                event: 'device_auth_started',
                deviceCodeHash: createHash('sha256').update(challenge.deviceCode).digest('hex').slice(0, 16),
                userCode: challenge.userCode,
                ...auditRequestContext(request),
            }),
        );

        return {
            ok: true,
            deviceCode: challenge.deviceCode,
            pollSecret: challenge.pollSecret,
            userCode: challenge.userCode,
            verificationUri: challenge.verificationUri,
            expiresAt: challenge.expiresAt,
            intervalSeconds: challenge.intervalSeconds,
        };
    }

    @Post('device/complete')
    async completeDeviceAuth(
        @Body() body: { deviceCode?: string; userCode?: string; email?: string; password?: string },
        @Req() request: Request,
    ) {
        const { email, password } = passwordCredentials(body);
        const deviceCode = normalizeDeviceCode(body.deviceCode);
        const userCode = normalizeDeviceCode(body.userCode);

        if (!deviceCode || !userCode) {
            throw new BadRequestException('deviceCode and userCode are required.');
        }

        const ref = this.firebaseAdmin.db().collection('device_auth_sessions').doc(`device_auth:${deviceCode}`);
        const snapshot = await ref.get();
        if (!snapshot.exists) {
            throw new BadRequestException('Unknown or expired device code.');
        }

        const record = snapshot.data() as {
            userCode?: string;
            status?: string;
            createdAt?: number;
            expiresAt?: number;
            uid?: string;
            email?: string;
            idToken?: string;
        };

        if (record.status !== 'pending') {
            throw new BadRequestException(`This device code is already ${record.status}.`);
        }

        if (isDeviceAuthExpired({ createdAt: Number(record.createdAt || Date.now()), expiresAt: Number(record.expiresAt || Date.now()) })) {
            await ref.set({ status: 'expired' }, { merge: true });
            throw new BadRequestException('This device code has expired. Please try again.');
        }

        if (record.userCode && normalizeDeviceCode(record.userCode) !== userCode) {
            throw new BadRequestException('User code does not match this device code.');
        }

        await this.enforceAuthRateLimit(email, request.ip || 'unknown', 3);

        const apiKey = process.env.FIREBASE_WEB_API_KEY || process.env.FIREBASE_API_KEY;
        if (!apiKey) {
            throw new InternalServerErrorException('Firebase web API key is not configured.');
        }

        const signInRes = await authUpstreamFetch(
            `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(apiKey)}`,
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email, password, returnSecureToken: true }),
            },
        );

        if (!signInRes.ok) {
            const errorBody = (await signInRes.json().catch(() => ({}))) as {
                error?: { message?: string };
                mfaPendingCredential?: string;
                mfaInfo?: Array<{
                    mfaEnrollmentId?: string;
                    displayName?: string;
                    totpInfo?: Record<string, unknown>;
                }>;
            };
            if (errorBody.mfaPendingCredential) {
                const mfaInfo = (errorBody.mfaInfo || [])
                    .filter(factor => Boolean(factor.totpInfo))
                    .map(factor => ({
                        mfaEnrollmentId: factor.mfaEnrollmentId || '',
                        displayName: factor.displayName || '',
                        factorId: 'totp',
                    }));
                if (!mfaInfo.some(factor => factor.mfaEnrollmentId)) {
                    throw new UnauthorizedException('No supported second factor is enrolled for this account.');
                }
                return {
                    mfaRequired: true,
                    mfaPendingCredential: sealMfaCredential(errorBody.mfaPendingCredential, email),
                    mfaInfo,
                };
            }
            throw new UnauthorizedException('Invalid email or password.');
        }

        const payload = (await signInRes.json()) as { idToken?: string; localId?: string; email?: string };
        if (!payload.idToken) {
            throw new InternalServerErrorException('Unable to complete device sign-in.');
        }

        await ref.set({
            status: 'approved',
            uid: payload.localId || '',
            email: payload.email || email,
            idToken: payload.idToken,
            approvedAt: Date.now(),
        }, { merge: true });

        return {
            ok: true,
            status: 'approved',
            email: payload.email || email,
            token: payload.idToken,
        };
    }

    @Post('device/mfa-complete')
    @HttpCode(200)
    async completeDeviceMfaAuth(
        @Body()
        body: {
            deviceCode?: string;
            userCode?: string;
            email?: string;
            mfaPendingCredential?: string;
            mfaEnrollmentId?: string;
            verificationCode?: string;
        },
        @Req() request: Request,
    ) {
        const deviceCode = normalizeDeviceCode(body.deviceCode);
        const userCode = normalizeDeviceCode(body.userCode);
        const email = String(body.email || '').trim().toLowerCase();
        const mfaPendingCredential = String(body.mfaPendingCredential || '');
        const mfaEnrollmentId = String(body.mfaEnrollmentId || '');
        const verificationCode = String(body.verificationCode || '').trim();
        if (
            !deviceCode ||
            !userCode ||
            !email ||
            !mfaPendingCredential ||
            !mfaEnrollmentId ||
            !/^\d{6}$/.test(verificationCode)
        ) {
            throw new BadRequestException('Complete all required device and authenticator fields.');
        }

        await this.enforceAuthRateLimit(email, request.ip || 'unknown', 3);

        const ref = this.firebaseAdmin.db().collection('device_auth_sessions').doc(`device_auth:${deviceCode}`);
        const snapshot = await ref.get();
        if (!snapshot.exists) throw new BadRequestException('Unknown or expired device code.');
        const record = snapshot.data() as {
            userCode?: string;
            status?: string;
            createdAt?: number;
            expiresAt?: number;
        };
        if (record.status !== 'pending') {
            throw new BadRequestException(`This device code is already ${record.status}.`);
        }
        if (isDeviceAuthExpired({ createdAt: Number(record.createdAt || Date.now()), expiresAt: Number(record.expiresAt || Date.now()) })) {
            await ref.set({ status: 'expired' }, { merge: true });
            throw new BadRequestException('This device code has expired. Please try again.');
        }
        if (record.userCode && normalizeDeviceCode(record.userCode) !== userCode) {
            throw new BadRequestException('User code does not match this device code.');
        }

        const mfaResponse = await authUpstreamFetch(
            `https://identitytoolkit.googleapis.com/v2/accounts/mfaSignIn:finalize?key=${encodeURIComponent(this.getFirebaseWebApiKey())}`,
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    mfaPendingCredential: openMfaCredential(mfaPendingCredential, email),
                    mfaEnrollmentId,
                    totpVerificationInfo: { verificationCode },
                }),
            },
        );
        const result = (await mfaResponse.json().catch(() => ({}))) as {
            idToken?: string;
            localId?: string;
            email?: string;
            error?: { message?: string };
        };
        if (!mfaResponse.ok || !result.idToken) {
            throw new UnauthorizedException(result.error?.message || 'The authenticator code is incorrect or expired.');
        }
        const decoded = await this.firebaseAdmin.auth().verifyIdToken(result.idToken, true);
        if (
            decoded.email?.toLowerCase() !== email ||
            result.email?.toLowerCase() !== email ||
            decoded.uid !== result.localId
        ) {
            throw new UnauthorizedException('The authenticator sign-in did not match the requested account.');
        }

        await ref.set({
            status: 'approved',
            uid: decoded.uid,
            email,
            idToken: result.idToken,
            approvedAt: Date.now(),
        }, { merge: true });
        return { ok: true, status: 'approved', email };
    }

    @Post('device/status')
    async getDeviceAuthStatus(
        @Body() body: { deviceCode?: string; pollSecret?: string },
    ) {
        const deviceCode = normalizeDeviceCode(body.deviceCode);
        const pollSecret = typeof body.pollSecret === 'string' ? body.pollSecret : '';
        if (!deviceCode || pollSecret.length < 32) {
            throw new BadRequestException('Device polling credentials are required.');
        }

        const ref = this.firebaseAdmin.db().collection('device_auth_sessions').doc(`device_auth:${deviceCode}`);
        return this.firebaseAdmin.db().runTransaction(async transaction => {
            const snapshot = await transaction.get(ref);
            if (!snapshot.exists) return { ok: true, status: 'expired' };

            const record = snapshot.data() as {
                status?: string;
                createdAt?: number;
                expiresAt?: number;
                pollSecretHash?: string;
                token?: string;
                idToken?: string;
                email?: string;
                credentialClaimedAt?: unknown;
            };
            if (
                !record.pollSecretHash ||
                !matchesDevicePollSecret(pollSecret, record.pollSecretHash)
            ) {
                throw new UnauthorizedException('Invalid device polling credentials.');
            }

            if (
                isDeviceAuthExpired({
                    createdAt: Number(record.createdAt || Date.now()),
                    expiresAt: Number(record.expiresAt || Date.now()),
                })
            ) {
                transaction.update(ref, {
                    status: 'expired',
                    token: FieldValue.delete(),
                    idToken: FieldValue.delete(),
                });
                return { ok: true, status: 'expired' };
            }

            const result = resolveDeviceAuthPollResult(record);
            if (result.kind !== 'approved') {
                return { ok: true, status: result.status };
            }
            if (!result.token) {
                throw new InternalServerErrorException(
                    'Approved device authorization has no credential to claim.',
                );
            }

            transaction.update(ref, {
                token: FieldValue.delete(),
                idToken: FieldValue.delete(),
                credentialClaimedAt: FieldValue.serverTimestamp(),
            });
            return {
                ok: true,
                status: result.status,
                email: result.email,
                token: result.token,
            };
        });
    }

    @Post('password-reset/request')
    @HttpCode(200)
    async requestPasswordReset(
        @Body() body: { email?: string; appId?: string; returnTo?: string },
        @Req() request: Request,
    ) {
        if (typeof body.email !== 'string' || !body.email.trim()) {
            throw new BadRequestException('Email address is required.');
        }
        const email = body.email.trim().toLowerCase();
        if (email.length > 254 || !isEmail(email)) {
            throw new BadRequestException('Enter a valid email address.');
        }

        const requestedAppId = body.appId?.trim().toLowerCase();
        if (
            requestedAppId &&
            !(await this.appsService.resolveId(requestedAppId)) &&
            requestedAppId !== 'infinity'
        ) {
            throw new BadRequestException('Unknown application for password reset.');
        }

        await this.enforceAuthRateLimit(email, request.ip || 'unknown', 5);

        const genericResponse = {
            success: true,
            message: 'If an account exists for this email, a reset email is on its way.',
        };
        let authUser;
        try {
            authUser = await this.firebaseAdmin.auth().getUserByEmail(email);
        } catch (error) {
            if (
                typeof error === 'object' &&
                error !== null &&
                'code' in error &&
                error.code === 'auth/user-not-found'
            ) {
                return genericResponse;
            }
            this.logger.error(
                JSON.stringify({
                    event: 'password_reset_user_lookup_failed',
                    emailHash: hashForAudit(email),
                    errorName: error instanceof Error ? error.name : 'unknown',
                }),
            );
            throw new BadGatewayException('Unable to process a password reset right now.');
        }

        if (
            authUser.disabled ||
            !authUser.email
        ) {
            return genericResponse;
        }

        try {
            const resetUrl = await this.firebaseAdmin.auth().generatePasswordResetLink(email);
            await this.resendService.sendPasswordResetEmail({
                email,
                userName: authUser.displayName || email.split('@')[0],
                resetUrl,
            });
        } catch (error) {
            this.logger.error(
                JSON.stringify({
                    event: 'password_reset_request_failed',
                    emailHash: hashForAudit(email),
                    errorName: error instanceof Error ? error.name : 'unknown',
                    errorCode:
                        typeof error === 'object' && error !== null && 'code' in error
                            ? error.code
                            : undefined,
                }),
            );
            throw new BadGatewayException('Unable to send a password reset email right now.');
        }

        return genericResponse;
    }

    private readBearerToken(authorization: string | undefined): string {
        if (!authorization?.startsWith('Bearer ')) {
            throw new UnauthorizedException('Missing Firebase ID token.');
        }
        return authorization.slice('Bearer '.length).trim();
    }

}
