import { HttpException, InternalServerErrorException } from '@nestjs/common';
import { Request, Response } from 'express';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { getClientIp as getTrustedClientIp, hashForAudit } from '../../common/security-audit';
import { ChefuAppId } from '../apps/app-registry';
import { FirebaseDecodedToken } from './auth-controller.types';
import { AuthProfileBase } from './auth-profile.base';
import { RegistrationMetadata } from './registration-metadata';
import { initializeEmailPreferences } from './initialize-email-preferences';
import { saveRegistrationAcquisition } from './registration-acquisition';
import { TRUSTED_DEVICE_CHALLENGE_COOKIE_NAME, TRUSTED_DEVICE_CHALLENGE_TTL_MS, TRUSTED_DEVICE_EMAIL_MAX_SENDS_PER_DAY, TRUSTED_DEVICE_EMAIL_SEND_COOLDOWNS_MS } from './auth.controller.base.shared';
export class AuthIdentityBase extends AuthProfileBase {
    protected async recordServerDetectedCountry(email: string | undefined, request: Request) {
        const normalizedEmail = email?.trim().toLowerCase();
        const updates = this.serverDetectedCountryUpdates(request);
        if (!normalizedEmail || Object.keys(updates).length === 0)
            return false;
        try {
            await this.firebaseAdmin.db().collection('users')
                .doc(normalizedEmail).set(updates, { merge: true });
            return true;
        }
        catch (error) {
            this.logger.warn(JSON.stringify({
                event: 'auth_detected_country_update_failed',
                emailHash: hashForAudit(normalizedEmail),
                errorName: error instanceof Error ? error.name : 'unknown',
            }));
            return false;
        }
    }
    protected async consumeSignupSignInAlertSuppression(email: string) {
        const userRef = this.firebaseAdmin.db()
            .collection('users')
            .doc(email.trim().toLowerCase());
        return this.firebaseAdmin.db().runTransaction(async (transaction) => {
            const snapshot = await transaction.get(userRef);
            const expiresAt = snapshot.get('signupSignInAlertSuppressionExpiresAt');
            if (!expiresAt)
                return false;
            const expiresAtMs = expiresAt instanceof Date
                ? expiresAt.getTime()
                : expiresAt instanceof Timestamp
                    ? expiresAt.toMillis()
                    : 0;
            transaction.update(userRef, {
                signupSignInAlertSuppressionExpiresAt: FieldValue.delete(),
            });
            return expiresAtMs > Date.now();
        });
    }
    protected async ensureUserProfile(decodedToken: FirebaseDecodedToken, appId: ChefuAppId, request?: Request, registrationMetadata?: RegistrationMetadata, signupSession = false) {
        const email = decodedToken.email?.trim().toLowerCase();
        if (!email)
            return;
        const db = this.firebaseAdmin.db();
        const userRef = db.collection('users').doc(email);
        const appProfileRef = userRef.collection('appProfiles').doc(appId);
        const [userSnapshot, appProfileSnapshot] = await Promise.all([
            userRef.get(),
            appProfileRef.get(),
        ]);
        const existingUser = userSnapshot.data();
        const existingRoles = existingUser?.roles;
        const name = typeof existingUser?.fullname === 'string'
            ? existingUser.fullname
            : typeof existingUser?.name === 'string'
                ? existingUser.name
                : decodedToken.name || email.split('@')[0] || '';
        const nameParts = name.trim().split(/\s+/).filter(Boolean);
        const firstName = typeof existingUser?.firstName === 'string'
            ? existingUser.firstName
            : nameParts[0] || '';
        const lastName = typeof existingUser?.lastName === 'string'
            ? existingUser.lastName
            : nameParts.slice(1).join(' ');
        const now = FieldValue.serverTimestamp();
        let createdAt = existingUser?.createdAt;
        if (!createdAt) {
            const authUser = await this.firebaseAdmin.auth().getUser(decodedToken.uid);
            const creationTimeMs = Date.parse(authUser.metadata.creationTime);
            if (!Number.isFinite(creationTimeMs)) {
                throw new InternalServerErrorException('Unable to determine the account creation date.');
            }
            createdAt = Timestamp.fromMillis(creationTimeMs);
        }
        const detectedCountry = this.getDetectedCountry(request);
        const firebaseProfilePicture = this.normalizeFirebaseProfilePicture(decodedToken);
        const shouldSeedProfilePicture = firebaseProfilePicture && !this.stringValue(existingUser?.profilePicture);
        const existingAppEnabled =
            appProfileSnapshot.data()?.enabled ??
            (existingUser?.apps as Record<string, Record<string, unknown>> | undefined)?.[appId]?.enabled ??
            true;
        const batch = db.batch();
        batch.set(userRef, {
            createdAt,
            uid: decodedToken.uid,
            email,
            fullname: name,
            firstName,
            lastName,
            name: FieldValue.delete(),
            roles: Array.isArray(existingRoles) && existingRoles.length > 0
                ? existingRoles.map(String)
                : ['user'],
            ...(!this.stringValue(existingUser?.accountStatus)
                ? { accountStatus: 'active' }
                : {}),
            authProvider: decodedToken.firebase?.sign_in_provider || 'unknown',
            ...(registrationMetadata && !existingUser?.metadata ? { metadata: registrationMetadata } : {}),
            ...(shouldSeedProfilePicture
                ? {
                    profilePicture: firebaseProfilePicture,
                    profilePictureSource: 'firebase_auth',
                    profilePictureUpdatedAt: now,
                }
                : {}),
            ...(detectedCountry
                ? {
                    detectedCountryCode: detectedCountry.code,
                    detectedCountrySource: detectedCountry.source,
                    detectedCountryUpdatedAt: now,
                    ...(!existingUser?.countryCode
                        ? { countryCode: detectedCountry.code }
                        : {}),
                }
                : {}),
            lastLoginAt: now,
            updatedAt: now,
            apps: {
                [appId]: {
                    enabled: existingAppEnabled !== false,
                    ...(!appProfileSnapshot.exists ? { firstSeenAt: now } : {}),
                    lastSeenAt: now,
                },
            },
        }, { merge: true });
        batch.set(appProfileRef, {
            ...(registrationMetadata && !appProfileSnapshot.exists ? { metadata: registrationMetadata } : {}),
            ...(!appProfileSnapshot.exists ? { createdAt: now } : {}),
            appId,
            enabled: existingAppEnabled !== false,
            lastLoginAt: now,
            updatedAt: now,
        }, { merge: true });
        await batch.commit();
        if (signupSession || userSnapshot.exists === false) {
            await initializeEmailPreferences(db, userRef);
            if (registrationMetadata?.acquisition) {
                await saveRegistrationAcquisition(db, userRef, registrationMetadata.acquisition);
            }
        }
        try {
            await this.securityEvents.recordAccountActivity({
                uid: decodedToken.uid,
                email,
                eventType: 'signed_in',
            });
        }
        catch (error) {
            this.logger.error(JSON.stringify({
                event: 'account_activity_record_failed',
                activity: 'signed_in',
                uidHash: hashForAudit(decodedToken.uid),
                reason: error instanceof Error ? error.message : 'unknown',
            }));
        }
    }
    protected hashValue(value: string) {
        const secret = process.env.SIGNIN_ALERT_FINGERPRINT_SECRET ||
            this.firebaseAdmin.projectId() ||
            'chefu-signin-alert';
        return createHash('sha256').update(`${secret}:${value}`).digest('hex');
    }
    protected async issueTrustedDeviceEmailChallenge({ uid, email, userName, request, response, }: {
        uid: string;
        email: string;
        userName: string;
        request: Request;
        response: Response;
    }): Promise<{
        cooldownSeconds: number;
        resendsRemaining: number;
    }> {
        const code = String(randomInt(100000, 1000000));
        const challengeToken = randomBytes(32).toString('base64url');
        const now = Date.now();
        const expiresAt = Timestamp.fromMillis(now + TRUSTED_DEVICE_CHALLENGE_TTL_MS);
        const db = this.firebaseAdmin.db();
        const challengeRef = db
            .collection('auth_trusted_device_challenges')
            .doc(uid);
        const sendLimitRef = db
            .collection('auth_trusted_device_send_limits')
            .doc(uid);
        const sendResult = await db.runTransaction(async (transaction) => {
            const snapshot = await transaction.get(sendLimitRef);
            const limit = snapshot.data() as {
                sentAtMs?: number[];
            } | undefined;
            const recentSends = (Array.isArray(limit?.sentAtMs) ? limit.sentAtMs : [])
                .filter(sentAt => Number.isFinite(sentAt) && sentAt > now - 24 * 60 * 60000)
                .sort((left, right) => left - right);
            if (recentSends.length >= TRUSTED_DEVICE_EMAIL_MAX_SENDS_PER_DAY) {
                const retryAfterSeconds = Math.max(1, Math.ceil((recentSends[0] + 24 * 60 * 60000 - now) / 1000));
                throw new HttpException({
                    statusCode: 429,
                    message: 'Daily trusted-device email limit reached. Please try again later.',
                    retryAfterSeconds,
                    resendsRemaining: 0,
                }, 429);
            }
            const requiredCooldownMs = TRUSTED_DEVICE_EMAIL_SEND_COOLDOWNS_MS[recentSends.length];
            const retryAfterMs = recentSends.length
                ? recentSends[recentSends.length - 1] + requiredCooldownMs - now
                : 0;
            if (retryAfterMs > 0) {
                throw new HttpException({
                    statusCode: 429,
                    message: 'Please wait before requesting another trusted-device code.',
                    retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
                    resendsRemaining: Math.max(0, 3 - Math.max(0, recentSends.length - 1)),
                }, 429);
            }
            const updatedSends = [...recentSends, now];
            transaction.set(sendLimitRef, {
                sentAtMs: updatedSends,
                expiresAt: Timestamp.fromMillis(now + 24 * 60 * 60000),
            });
            transaction.set(challengeRef, {
                uid,
                codeHash: this.trustedDeviceCodeHash(uid, code),
                challengeTokenHash: createHash('sha256').update(challengeToken).digest('hex'),
                attempts: 0,
                expiresAt,
                emailHash: hashForAudit(email),
                userAgentHash: this.hashValue(request.headers['user-agent'] || 'unknown'),
                createdAt: FieldValue.serverTimestamp(),
            });
            return {
                cooldownSeconds: TRUSTED_DEVICE_EMAIL_SEND_COOLDOWNS_MS[updatedSends.length] === undefined
                    ? 0
                    : TRUSTED_DEVICE_EMAIL_SEND_COOLDOWNS_MS[updatedSends.length] / 1000,
                resendsRemaining: Math.max(0, 3 - Math.max(0, updatedSends.length - 1)),
            };
        });
        await this.resendService.sendEmailVerification({
            email,
            userName,
            code,
            expiresIn: '10 minutes',
            appName: 'Chefu Technologies',
        });
        response.cookie(TRUSTED_DEVICE_CHALLENGE_COOKIE_NAME, challengeToken, {
            ...this.getCookieOptions(),
            maxAge: TRUSTED_DEVICE_CHALLENGE_TTL_MS,
        });
        return sendResult;
    }
    protected signInAlertThrottleMs() {
        const configuredMinutes = Number(process.env.SIGNIN_ALERT_THROTTLE_MINUTES || 360);
        const safeMinutes = Number.isFinite(configuredMinutes)
            ? Math.min(Math.max(configuredMinutes, 5), 24 * 60)
            : 360;
        return safeMinutes * 60 * 1000;
    }
    protected timestampToMillis(value: unknown) {
        if (value &&
            typeof value === 'object' &&
            'toMillis' in value &&
            typeof (value as {
                toMillis?: unknown;
            }).toMillis === 'function') {
            return (value as {
                toMillis: () => number;
            }).toMillis();
        }
        if (value &&
            typeof value === 'object' &&
            'toDate' in value &&
            typeof (value as {
                toDate?: unknown;
            }).toDate === 'function') {
            return (value as {
                toDate: () => Date;
            }).toDate().getTime();
        }
        return 0;
    }
    protected getClientIp(request: Request) {
        return getTrustedClientIp(request);
    }
    protected ipFingerprintSource(request: Request) {
        const ip = this.getClientIp(request) || 'unknown';
        if (ip.includes(':')) {
            return ip.split(':').filter(Boolean).slice(0, 4).join(':') || ip;
        }
        const parts = ip.split('.');
        if (parts.length === 4) {
            return `${parts[0]}.${parts[1]}.${parts[2]}.0`;
        }
        return ip;
    }
    protected signInAlertFingerprint(provider: string, request: Request) {
        return this.hashValue([
            provider,
            this.ipFingerprintSource(request),
            request.headers['user-agent'] || 'unknown',
        ].join('|'));
    }
}
