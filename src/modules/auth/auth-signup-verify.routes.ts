import { BadRequestException, Body, ConflictException, Headers, HttpCode, HttpException, Post, Req, Res } from '@nestjs/common';
import { Request, Response } from 'express';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import isEmail from 'validator/lib/isEmail';
import { hashForAudit } from '../../common/security-audit';
import { CHEFU_APP_HEADER } from '../apps/app-registry';
import { stopSignupReminders } from '../email/signup-reminders';
import { afterSuccessfulAuthResponse } from './auth-performance';
import { AuthSignupSendRoutes } from './auth-signup-send.routes';
import { normalizeRegistrationMetadata } from './registration-metadata';
import { resolveRegistrationOrigin } from './registration-origin';

export abstract class AuthSignupVerifyRoutes extends AuthSignupSendRoutes {
    @Post('email-verification/verify')
    @HttpCode(200)
    async verifyEmailVerificationCode(
        @Body() body: {
            email?: string;
            code?: string;
            password?: string;
            displayName?: string;
            metadata?: unknown;
            returnTo?: unknown;
        },
        @Headers(CHEFU_APP_HEADER) chefuApp: string | undefined,
        @Req() request: Request,
        @Res({ passthrough: true }) response: Response,
    ) {
        if (typeof body?.email !== 'string' || !body.email.trim()) {
            throw new BadRequestException('Email address is required.');
        }
        const email = body.email.trim().toLowerCase();
        const code = typeof body.code === 'string' ? body.code.trim() : '';
        const password = typeof body.password === 'string' ? body.password : '';
        const displayName = typeof body.displayName === 'string' ? body.displayName.trim() : '';
        if (email.length > 254 || !isEmail(email)) {
            throw new BadRequestException('Enter a valid email address.');
        }
        if (!/^\d{6}$/.test(code)) {
            throw new BadRequestException('Enter the 6-digit verification code.');
        }
        if (password.length < 6 || password.length > 128) {
            throw new BadRequestException('Password must be between 6 and 128 characters.');
        }
        if (!displayName || displayName.length > 120) {
            throw new BadRequestException('Enter a name up to 120 characters.');
        }
        const sessionAppId = await this.resolveSessionAppId(chefuApp);
        const registrationMetadata = {
            ...normalizeRegistrationMetadata(body.metadata),
            ...await resolveRegistrationOrigin(sessionAppId, body.returnTo, this.appsService, request.headers['user-agent']),
        };
        await this.enforceAuthRateLimit(email, request.ip || 'unknown');

        const ref = this.firebaseAdmin.db()
            .collection('email_verification_challenges')
            .doc(createHash('sha256').update(email).digest('hex'));
        const claim = randomBytes(32).toString('hex');
        const claimHash = createHash('sha256').update(claim).digest('hex');
        const now = Date.now();
        const claimResult = await this.firebaseAdmin.db().runTransaction(async transaction => {
            const snapshot = await transaction.get(ref);
            if (!snapshot.exists) return 'missing' as const;

            const data = snapshot.data() as {
                codeHash?: string;
                expiresAt?: Timestamp | Date;
                attempts?: number;
                status?: string;
                creationClaimExpiresAt?: Timestamp | Date;
                appName?: string;
                userName?: string;
            };
            const expiresAt = data.expiresAt instanceof Date
                ? data.expiresAt.getTime()
                : data.expiresAt?.toMillis() ?? 0;
            const claimExpiresAt = data.creationClaimExpiresAt instanceof Date
                ? data.creationClaimExpiresAt.getTime()
                : data.creationClaimExpiresAt?.toMillis() ?? 0;
            if (data.status === 'creating' && claimExpiresAt > now) {
                return 'in-progress' as const;
            }
            if (expiresAt <= now) {
                transaction.delete(ref);
                return 'expired' as const;
            }
            if (Number(data.attempts || 0) >= 3) {
                transaction.delete(ref);
                return 'locked' as const;
            }
            const submittedHash = createHash('sha256').update(code).digest();
            const expectedHash = Buffer.from(data.codeHash || '', 'hex');
            if (
                expectedHash.length !== submittedHash.length ||
                !timingSafeEqual(expectedHash, submittedHash)
            ) {
                const attempts = Number(data.attempts || 0) + 1;
                if (attempts >= 3) transaction.delete(ref);
                else transaction.update(ref, { attempts });
                return { result: 'invalid' as const, attemptsRemaining: Math.max(0, 3 - attempts) };
            }

            transaction.update(ref, {
                status: 'creating',
                creationClaimHash: claimHash,
                creationClaimExpiresAt: Timestamp.fromMillis(now + 2 * 60_000),
            });
            return {
                result: 'claimed' as const,
                attemptsRemaining: 3,
                appName: data.appName || 'Chefu Technologies',
                userName: data.userName || displayName,
            };
        });

        if (claimResult === 'missing') {
            throw new BadRequestException('No active verification code found.');
        }
        if (claimResult === 'expired') {
            throw new BadRequestException('Verification code has expired.');
        }
        if (claimResult === 'locked') {
            throw new HttpException(
                {
                    statusCode: 400,
                    message: 'Too many incorrect codes. Request a new code.',
                    attemptsRemaining: 0,
                },
                400,
            );
        }
        if (claimResult === 'in-progress') {
            throw new ConflictException('Registration is already being completed.');
        }
        if (claimResult.result === 'invalid') {
            throw new HttpException(
                {
                    statusCode: 400,
                    message: 'Incorrect verification code.',
                    attemptsRemaining: claimResult.attemptsRemaining,
                },
                400,
            );
        }
        let createdUid: string;
        try {
            const firebaseAuth = this.firebaseAdmin.auth();
            let createdUser;
            try {
                const existingUser = await firebaseAuth.getUserByEmail(email);
                if (existingUser.emailVerified) {
                    throw new ConflictException('This email is already registered. Try logging in.');
                }
                createdUser = await firebaseAuth.updateUser(existingUser.uid, {
                    password,
                    displayName,
                    emailVerified: true,
                    disabled: false,
                });
            } catch (error) {
                const errorCode =
                    typeof error === 'object' && error !== null && 'code' in error
                        ? String(error.code)
                        : '';
                if (errorCode !== 'auth/user-not-found') throw error;
                createdUser = await firebaseAuth.createUser({
                    email,
                    password,
                    displayName,
                    emailVerified: true,
                    disabled: false,
                });
            }
            createdUid = createdUser.uid;
        } catch (error) {
            const codeValue =
                typeof error === 'object' && error !== null && 'code' in error
                    ? String(error.code)
                    : '';
            try {
                await this.firebaseAdmin.db().runTransaction(async transaction => {
                    const current = await transaction.get(ref);
                    if (current.get('creationClaimHash') !== claimHash) return;
                    if (codeValue === 'auth/email-already-exists') {
                        transaction.delete(ref);
                        return;
                    }
                    transaction.update(ref, {
                        status: 'pending',
                        creationClaimHash: FieldValue.delete(),
                        creationClaimExpiresAt: FieldValue.delete(),
                    });
                });
            } catch (releaseError) {
                this.logger.error(
                    JSON.stringify({
                        event: 'registration_challenge_release_failed',
                        emailHash: hashForAudit(email),
                        reason: releaseError instanceof Error ? releaseError.message : 'unknown',
                    }),
                );
            }
            if (codeValue === 'auth/email-already-exists') {
                throw new ConflictException('This email is already registered. Try logging in.');
            }
            throw error;
        }

        await stopSignupReminders(this.firebaseAdmin, this.resendService, email);

        const signupAlertSuppressionExpiresAt = Timestamp.fromMillis(
            Date.now() + 5 * 60_000,
        );
        try {
            await this.firebaseAdmin.db()
                .collection('users')
                .doc(email)
                .set(
                    { signupSignInAlertSuppressionExpiresAt: signupAlertSuppressionExpiresAt },
                    { merge: true },
                );
        } catch (error) {
            this.logger.error(
                JSON.stringify({
                    event: 'signup_sign_in_alert_suppression_write_failed',
                    emailHash: hashForAudit(email),
                    reason: error instanceof Error ? error.message : 'unknown',
                }),
            );
        }

        const signupCustomToken = await this.firebaseAdmin.auth().createCustomToken(
            createdUid,
            { chefu_auth_provider: 'password' },
        );
        const signupIdToken = await this.exchangeCustomTokenForIdToken(
            signupCustomToken,
        );
        await this.createSession(
            `Bearer ${signupIdToken}`,
            chefuApp,
            request,
            response,
            true,
            true,
            registrationMetadata,
        );
        try {
            await this.firebaseAdmin.db().runTransaction(async transaction => {
                const current = await transaction.get(ref);
                if (current.get('creationClaimHash') === claimHash) {
                    transaction.delete(ref);
                }
            });
        } catch (error) {
            this.logger.error(
                JSON.stringify({
                    event: 'registration_challenge_cleanup_failed',
                    emailHash: hashForAudit(email),
                    reason: error instanceof Error ? error.message : 'unknown',
                }),
            );
        }
        await this.recordAccountSecurityActivity(
            createdUid,
            email,
            'email_verified',
        );
        afterSuccessfulAuthResponse(
            response,
            () => this.resendService.sendSignupWelcomeEmail({
                userId: createdUid,
                email,
                userName: claimResult.userName,
                appName: claimResult.appName,
            }),
            error => {
                this.logger.error(
                    JSON.stringify({
                        event: 'signup_welcome_email_failed',
                        emailHash: hashForAudit(email),
                        reason: error instanceof Error ? error.message : 'unknown',
                    }),
                );
            },
        );
        return {
            success: true,
            verified: true,
            message: 'Email verified and account created.',
            app: sessionAppId,
        };
    }

}
