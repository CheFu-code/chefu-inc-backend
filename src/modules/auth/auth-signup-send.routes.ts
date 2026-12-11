import { BadRequestException, Body, ConflictException, HttpCode, HttpException, Post, Req } from '@nestjs/common';
import { Request } from 'express';
import { Timestamp } from 'firebase-admin/firestore';
import { createHash, randomInt } from 'node:crypto';
import isEmail from 'validator/lib/isEmail';
import { startSignupReminders } from '../email/signup-reminders';
import { AuthSecurityRoutes } from './auth-security.routes';

export abstract class AuthSignupSendRoutes extends AuthSecurityRoutes {
    @Post('email-verification/send')
    @HttpCode(200)
    async sendEmailVerificationCode(
        @Body() body: { email?: string; userName?: string; appId?: string },
        @Req() request: Request,
    ) {
        if (typeof body.email !== 'string' || !body.email.trim()) {
            throw new BadRequestException(
                'Email address was not included. Refresh the registration page and try again.',
            );
        }
        const email = body.email.trim().toLowerCase();
        if (email.length > 254 || !isEmail(email)) {
            throw new BadRequestException('Enter a valid email address.');
        }
        const appId = body.appId?.trim().toLowerCase();
        const requestedAppId = appId
            ? await this.appsService.resolveId(appId)
            : null;
        if (appId && !requestedAppId && appId !== 'infinity') {
            throw new BadRequestException('Unknown application for email verification.');
        }
        const appName = appId === 'infinity'
            ? 'Infinity'
            : requestedAppId
                ? this.appsService.list().find(app => app.id === requestedAppId)?.name ||
                'Chefu Technologies'
                : 'Chefu Technologies';
        await this.enforceAuthRateLimit(email, request.ip || 'unknown');

        try {
            const existingUser = await this.firebaseAdmin.auth().getUserByEmail(email);
            if (existingUser.emailVerified) {
                throw new ConflictException('This email is already registered. Try logging in.');
            }
        } catch (error) {
            if (error instanceof ConflictException) throw error;
            if (
                typeof error !== 'object' ||
                error === null ||
                !('code' in error) ||
                error.code !== 'auth/user-not-found'
            ) {
                throw error;
            }
        }

        const code = String(randomInt(100000, 1000000));
        const codeHash = createHash('sha256').update(code).digest('hex');
        const ref = this.firebaseAdmin.db()
            .collection('email_verification_challenges')
            .doc(createHash('sha256').update(email).digest('hex'));
        const sendLimitRef = this.firebaseAdmin.db()
            .collection('email_verification_send_limits')
            .doc(createHash('sha256').update(email).digest('hex'));
        const now = Date.now();

        const sendResult = await this.firebaseAdmin.db().runTransaction(async transaction => {
            const [existing, sendLimit] = await Promise.all([
                transaction.get(ref),
                transaction.get(sendLimitRef),
            ]);
            const data = existing.data() as {
                status?: string;
                creationClaimExpiresAt?: Timestamp | Date;
            } | undefined;
            const claimExpiresAt = data?.creationClaimExpiresAt instanceof Date
                ? data.creationClaimExpiresAt.getTime()
                : data?.creationClaimExpiresAt?.toMillis() ?? 0;
            if (data?.status === 'creating' && claimExpiresAt > now) {
                throw new ConflictException('Registration is already being completed.');
            }

            const limitData = sendLimit.data() as { sentAtMs?: number[] } | undefined;
            const recentSends = (Array.isArray(limitData?.sentAtMs) ? limitData.sentAtMs : [])
                .filter(sentAt => Number.isFinite(sentAt) && sentAt > now - 24 * 60 * 60_000)
                .sort((left, right) => left - right);
            if (recentSends.length >= 4) {
                const retryAfterSeconds = Math.max(
                    1,
                    Math.ceil((recentSends[0] + 24 * 60 * 60_000 - now) / 1000),
                );
                throw new HttpException(
                    {
                        statusCode: 429,
                        message: 'Daily verification email limit reached. Please try again later.',
                        retryAfterSeconds,
                        resendsRemaining: 0,
                    },
                    429,
                );
            }

            const cooldownBySendCountMs = [0, 60_000, 150_000, 300_000];
            const requiredCooldownMs = cooldownBySendCountMs[recentSends.length];
            const retryAfterMs = recentSends.length
                ? recentSends[recentSends.length - 1] + requiredCooldownMs - now
                : 0;
            if (retryAfterMs > 0) {
                throw new HttpException(
                    {
                        statusCode: 429,
                        message: 'Please wait before requesting another verification code.',
                        retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
                        resendsRemaining: Math.max(0, 3 - Math.max(0, recentSends.length - 1)),
                    },
                    429,
                );
            }

            transaction.set(ref, {
                email,
                userName: String(body.userName || '').trim().slice(0, 120) || null,
                appName,
                codeHash,
                expiresAt: Timestamp.fromMillis(now + 10 * 60_000),
                lastSentAt: Timestamp.fromMillis(now),
                attempts: 0,
                status: 'pending',
            });
            const updatedSends = [...recentSends, now];
            transaction.set(sendLimitRef, {
                sentAtMs: updatedSends,
                expiresAt: Timestamp.fromMillis(now + 24 * 60 * 60_000),
            });
            const cooldownSeconds =
                cooldownBySendCountMs[updatedSends.length] === undefined
                    ? 0
                    : cooldownBySendCountMs[updatedSends.length] / 1000;
            return {
                cooldownSeconds,
                resendsRemaining: Math.max(0, 3 - Math.max(0, updatedSends.length - 1)),
            };
        });

        try {
            await this.resendService.sendEmailVerification({
                email,
                userName: String(body.userName || '').trim().slice(0, 120) || undefined,
                code,
                expiresIn: '10 minutes',
                appName,
            });
        } catch (error) {
            await this.firebaseAdmin.db().runTransaction(async transaction => {
                const current = await transaction.get(ref);
                if (current.get('codeHash') === codeHash) transaction.delete(ref);
            });
            throw error;
        }

        const remindersScheduled = await startSignupReminders(this.firebaseAdmin, this.resendService, {
            email, userName: String(body.userName || '').trim().slice(0, 120), appName, codeHash,
        });
        return {
            success: true,
            remindersScheduled,
            message: 'Verification code sent to your email.',
            ...sendResult,
        };
    }

}
