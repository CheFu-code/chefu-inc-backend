import { HttpException } from '@nestjs/common';
import { Country } from 'country-state-city';
import { Request } from 'express';
import { FieldValue } from 'firebase-admin/firestore';
import { hashForAudit } from '../../common/security-audit';
import { ChefuAppId } from '../apps/app-registry';
import { SignInAlertDecision } from './auth-controller.types';
import { AuthIdentityBase } from './auth-identity.base';
export { decodeJwtPayload, TRUSTED_DEVICE_CHALLENGE_COOKIE_NAME, TRUSTED_DEVICE_CHALLENGE_TTL_MS, TRUSTED_DEVICE_CODE_MAX_ATTEMPTS, TRUSTED_DEVICE_COOKIE_NAME, TRUSTED_DEVICE_EMAIL_MAX_SENDS_PER_DAY, TRUSTED_DEVICE_EMAIL_SEND_COOLDOWNS_MS, TRUSTED_DEVICE_TTL_MS } from './auth.controller.base.shared';
export class AuthControllerBase extends AuthIdentityBase {
    protected async reserveSignInAlert({ email, provider, request, }: {
        email: string;
        provider: string;
        request: Request;
    }): Promise<SignInAlertDecision> {
        const normalizedEmail = email.trim().toLowerCase();
        const userRef = this.firebaseAdmin.db().collection('users').doc(normalizedEmail);
        const fingerprint = this.signInAlertFingerprint(provider, request);
        const userAgentHash = this.hashValue(request.headers['user-agent'] || 'unknown');
        const ipHash = this.hashValue(this.ipFingerprintSource(request));
        const detectedCountry = this.getDetectedCountry(request);
        const throttleMs = this.signInAlertThrottleMs();
        const nowMs = Date.now();
        return this.firebaseAdmin.db().runTransaction(async (tx) => {
            const snapshot = await tx.get(userRef);
            const data = snapshot.data() || {};
            const existingAlert = data.signInAlert &&
                typeof data.signInAlert === 'object' &&
                !Array.isArray(data.signInAlert)
                ? (data.signInAlert as Record<string, unknown>)
                : {};
            const lastFingerprint = this.stringValue(existingAlert.fingerprint);
            const lastCountryCode = this.stringValue(existingAlert.countryCode);
            const lastSentAtMs = this.numberValue(existingAlert.lastSentAtMs, 0) ||
                this.timestampToMillis(existingAlert.lastSentAt);
            const isFirstAlert = !lastSentAtMs;
            const isNewFingerprint = Boolean(lastFingerprint) && lastFingerprint !== fingerprint;
            const countryChanged = Boolean(detectedCountry?.code) &&
                Boolean(lastCountryCode) &&
                lastCountryCode !== detectedCountry?.code;
            const throttleExpired = !lastSentAtMs || nowMs - lastSentAtMs >= throttleMs;
            const shouldSend = isFirstAlert || isNewFingerprint || countryChanged || throttleExpired;
            const reason = isFirstAlert
                ? 'first_alert'
                : isNewFingerprint
                    ? 'new_device_or_network'
                    : countryChanged
                        ? 'country_changed'
                        : throttleExpired
                            ? 'throttle_expired'
                            : 'recent_same_session';
            tx.set(userRef, {
                signInAlert: {
                    ...existingAlert,
                    fingerprint,
                    provider,
                    countryCode: detectedCountry?.code || null,
                    countrySource: detectedCountry?.source || null,
                    userAgentHash,
                    ipHash,
                    lastSeenAt: FieldValue.serverTimestamp(),
                    lastSeenAtMs: nowMs,
                    ...(shouldSend
                        ? {
                            lastSentAt: FieldValue.serverTimestamp(),
                            lastSentAtMs: nowMs,
                            lastSentReason: reason,
                        }
                        : {
                            lastSuppressedAt: FieldValue.serverTimestamp(),
                            lastSuppressedAtMs: nowMs,
                            lastSuppressedReason: reason,
                        }),
                },
                updatedAt: FieldValue.serverTimestamp(),
            }, { merge: true });
            return {
                reason,
                shouldSend,
                throttleMs,
            };
        });
    }
    protected async sendThrottledSignInNotification({ email, provider, request, uid, userName, appId, }: {
        email: string;
        provider: string;
        request: Request;
        uid: string;
        userName?: string;
        appId?: ChefuAppId;
    }) {
        try {
            const decision = await this.reserveSignInAlert({
                email,
                provider,
                request,
            });
            if (!decision.shouldSend) {
                this.logger.log(JSON.stringify({
                    event: 'auth_sign_in_notification_suppressed',
                    uidHash: hashForAudit(uid),
                    emailHash: hashForAudit(email),
                    reason: decision.reason,
                    throttleMs: decision.throttleMs,
                }));
                return;
            }
            const countryCode = this.getDetectedCountry(request)?.code;
            const country = countryCode
                ? Country.getCountryByCode(countryCode)?.name || countryCode
                : undefined;
            await this.resendService.sendSignInNotification({
                email,
                userName,
                provider,
                deviceInfo: request.headers['user-agent'] || undefined,
                ipAddress: this.getClientIp(request),
                country,
                timestamp: new Date(),
                appId,
            });
            this.logger.log(JSON.stringify({
                event: 'auth_sign_in_notification_sent',
                uidHash: hashForAudit(uid),
                emailHash: hashForAudit(email),
                reason: decision.reason,
            }));
        }
        catch (error) {
            this.logger.error(JSON.stringify({
                event: 'auth_sign_in_notification_failed',
                uidHash: hashForAudit(uid),
                emailHash: hashForAudit(email),
                reason: error instanceof Error ? error.message : 'unknown',
            }));
        }
    }
    protected async enforceAuthRateLimit(email: string, ip: string, emailLimit = 5) {
        const windowMs = 15 * 60 * 1000; // 15 minutes
        const [byEmail, byIp] = await Promise.all([
            this.runtimeLimits.reserve({
                collection: 'runtime_auth_rate_limits',
                key: `email:${email}`,
                limit: emailLimit,
                windowMs,
            }),
            this.runtimeLimits.reserve({
                collection: 'runtime_auth_rate_limits',
                key: `ip:${ip}`,
                limit: 20,
                windowMs,
            }),
        ]);
        if (byEmail.limited || byIp.limited) {
            const retryAfter = Math.max(byEmail.retryAfterSeconds, byIp.retryAfterSeconds);
            this.logger.warn(JSON.stringify({
                event: 'auth_rate_limit_denied',
                reason: byEmail.limited ? 'per_email' : 'per_ip',
                ipHash: hashForAudit(ip),
                emailHash: hashForAudit(email),
                retryAfterSeconds: retryAfter,
            }));
            throw new HttpException({
                statusCode: 429,
                error: 'Too Many Requests',
                message: `Too many login attempts. Please try again in ${retryAfter} seconds.`,
                retryAfter,
            }, 429);
        }
    }
}
