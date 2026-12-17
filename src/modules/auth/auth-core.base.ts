import { authUpstreamFetch } from './auth-upstream';
import { BadGatewayException, BadRequestException, Inject, InternalServerErrorException, Logger, UnauthorizedException } from '@nestjs/common';
import { Request, Response } from 'express';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { createHash, createHmac } from 'node:crypto';
import { RuntimeLimitService } from '../../common/runtime-limit.service';
import { hashForAudit } from '../../common/security-audit';
import { ChefuAppId } from '../apps/app-registry';
import { AppsService } from '../apps/apps.service';
import { ResendService } from '../email/resend.service';
import { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';
import { MfaBackupCodeService } from './mfa-backup-code.service';
import { PasskeyService } from './passkey.service';
import { ProfilePictureService } from './profile-picture.service';
import { AccountSecurityActivityType, SecurityEventsService, } from './security-events.service';
import { SessionSignerService } from './session-signer.service';
import { SESSION_COOKIE_NAME, SESSION_MAX_AGE_SECONDS, SESSION_META_AUDIENCE, SESSION_META_ISSUER, SessionMeta } from './session.constants';
import { identifyBrowser } from './trusted-device-token';
import { TrustedDeviceService, VerifiedDeviceFactor } from './trusted-device.service';
export class AuthCoreBase {
    protected readonly logger = new Logger('AuthController');
    constructor(
    @Inject(FirebaseAdminService)
    protected readonly firebaseAdmin: FirebaseAdminService,
    @Inject(SessionSignerService)
    protected readonly sessionSigner: SessionSignerService,
    @Inject(MfaBackupCodeService)
    protected readonly mfaBackupCodes: MfaBackupCodeService,
    @Inject(ResendService)
    protected readonly resendService: ResendService,
    @Inject(AppsService)
    protected readonly appsService: AppsService,
    @Inject(SecurityEventsService)
    protected readonly securityEvents: SecurityEventsService,
    @Inject(RuntimeLimitService)
    protected readonly runtimeLimits: RuntimeLimitService,
    @Inject(ProfilePictureService)
    protected readonly profilePictureService: ProfilePictureService,
    @Inject(PasskeyService)
    protected readonly passkeyService: PasskeyService) { }
    protected async recordAccountSecurityActivity(uid: string, email: string, eventType: AccountSecurityActivityType) {
        try {
            await this.securityEvents.recordAccountActivity({ uid, email, eventType });
        }
        catch (error) {
            this.logger.error(JSON.stringify({
                event: 'account_activity_record_failed',
                activity: eventType,
                uidHash: hashForAudit(uid),
                reason: error instanceof Error ? error.message : 'unknown',
            }));
        }
    }
    protected async recordSignedOutActivity(request: Request, eventType: 'signed_out' | 'sessions_revoked') {
        const sessionCookie = request.cookies?.[SESSION_COOKIE_NAME];
        if (!sessionCookie)
            return;
        try {
            const decoded = await this.firebaseAdmin
                .auth()
                .verifySessionCookie(sessionCookie, false);
            if (decoded.uid && decoded.email) {
                await this.recordAccountSecurityActivity(decoded.uid, decoded.email, eventType);
            }
        }
        catch (error) {
            this.logger.warn(JSON.stringify({
                event: 'account_activity_record_failed',
                activity: eventType,
                reason: error instanceof Error ? error.message : 'unknown',
            }));
        }
    }
    protected buildSessionMeta({ email, name, roles, uid, profilePicture, }: {
        email: string;
        name?: string;
        roles: string[];
        uid: string;
        profilePicture?: string;
    }): SessionMeta {
        const now = Math.floor(Date.now() / 1000);
        return {
            aud: SESSION_META_AUDIENCE,
            uid,
            email,
            name,
            profilePicture,
            roles,
            iat: now,
            exp: now + SESSION_MAX_AGE_SECONDS,
            iss: SESSION_META_ISSUER,
        };
    }
    protected assertRecentFirebaseSignIn(authTime?: number) {
        const maxAgeSeconds = Number(process.env.AUTH_SESSION_MAX_AUTH_AGE_SECONDS || 5 * 60);
        const safeMaxAgeSeconds = Number.isFinite(maxAgeSeconds)
            ? Math.min(Math.max(maxAgeSeconds, 60), 24 * 60 * 60)
            : 5 * 60;
        const now = Math.floor(Date.now() / 1000);
        if (!Number.isSafeInteger(authTime) || !authTime || authTime > now + 60 || now - authTime > safeMaxAgeSeconds) {
            throw new UnauthorizedException('Recent sign-in required.');
        }
    }
    protected async recordSessionRevocation(email: string | undefined, uid: string) {
        const normalizedEmail = email?.trim().toLowerCase();
        if (!normalizedEmail)
            return;
        await this.firebaseAdmin
            .db()
            .collection('users')
            .doc(normalizedEmail)
            .set({
            sessionRevokedAt: FieldValue.serverTimestamp(),
            sessionRevokedUid: uid,
            updatedAt: FieldValue.serverTimestamp(),
        }, { merge: true });
    }
    protected async revokeTrustedAuthDevices(uid: string) {
        return new TrustedDeviceService(this.firebaseAdmin).revoke(uid, undefined, true);
    }
    protected async revokeCredentialSessions(uid: string, email: string | undefined, reason: 'password_changed' | 'mfa_disabled') {
        await this.firebaseAdmin.auth().revokeRefreshTokens(uid);
        await Promise.all([
            this.recordSessionRevocation(email, uid),
            this.securityEvents.publishSubjectRevocation({
                actor: uid,
                email,
                reason,
                uid,
            }),
            this.revokeTrustedAuthDevices(uid),
        ]);
    }
    protected async revokeTrustedDevicesInvalidatedByCredentialChange(uid: string) {
        return new TrustedDeviceService(this.firebaseAdmin).revokeForCredentialChange(uid);
    }
    protected async revokeCurrentSession(request: Request) {
        const sessionCookie = request.cookies?.[SESSION_COOKIE_NAME];
        if (!sessionCookie) {
            throw new UnauthorizedException('No shared session was available to revoke. Sign in again and retry to sign-out.');
        }
        const decoded = await this.firebaseAdmin
            .auth()
            .verifySessionCookie(sessionCookie, false);
        if (!decoded.uid) {
            throw new UnauthorizedException('The shared session could not be verified.');
        }
        // Check the existing Firebase boundary before moving it for logout. This
        // must happen first: a prior password reset must not be mistaken for logout.
        await this.revokeTrustedDevicesInvalidatedByCredentialChange(decoded.uid);
        await this.firebaseAdmin.auth().revokeRefreshTokens(decoded.uid);
        const signedOutUser = await this.firebaseAdmin.auth().getUser(decoded.uid);
        const sessionOnlyValidAfterMs = Date.parse(signedOutUser.tokensValidAfterTime || '');
        if (Number.isFinite(sessionOnlyValidAfterMs)) {
            await this.firebaseAdmin.db().collection('auth_trusted_device_state')
                .doc(decoded.uid).set({
                sessionOnlyValidAfterMs,
                updatedAt: FieldValue.serverTimestamp(),
            }, { merge: true });
        }
        await this.recordSessionRevocation(decoded.email, decoded.uid);
        await this.securityEvents.publishSubjectRevocation({
            actor: decoded.uid,
            email: decoded.email,
            reason: 'global_logout',
            uid: decoded.uid,
        });
        return {
            revoked: true,
            uidHash: hashForAudit(decoded.uid),
            emailHash: hashForAudit(decoded.email),
        };
    }
    protected async isTrustedAuthDevice(uid: string, request: Request) {
        try {
            return await new TrustedDeviceService(this.firebaseAdmin).verify(uid, request);
        }
        catch {
            return false;
        }
    }
    protected trustedDeviceName(userAgent: string) { return identifyBrowser(userAgent).deviceName; }
    protected trustedDeviceCodeHash(uid: string, code: string) {
        const secret = process.env.AUTH_SESSION_SECRET ||
            process.env.SESSION_COOKIE_SECRET ||
            process.env.FIREBASE_SERVICE_ACCOUNT;
        if (!secret) {
            throw new InternalServerErrorException('Trusted-device verification is not configured.');
        }
        return createHmac('sha256', secret).update(`${uid}:${code}`).digest('hex');
    }
    protected async rememberTrustedAuthDevice({ uid, request, response, proof }: {
        uid: string;
        request: Request;
        response: Response;
        source: 'signup' | 'explicit_choice';
        proof: VerifiedDeviceFactor;
    }) {
        return new TrustedDeviceService(this.firebaseAdmin).register(uid, proof, request, response);
    }
    protected getCookieOptions() {
        const cookieDomain = process.env.NODE_ENV === 'production'
            ? process.env.AUTH_COOKIE_DOMAIN || undefined
            : undefined;
        return {
            httpOnly: true,
            secure: process.env.NODE_ENV === 'production',
            sameSite: 'lax' as const,
            path: '/',
            domain: cookieDomain,
            maxAge: SESSION_MAX_AGE_SECONDS * 1000,
        };
    }
    protected async resolveSessionAppId(chefuApp: string | undefined): Promise<ChefuAppId> {
        const resolvedAppId = await this.appsService.resolveId(chefuApp);
        if (chefuApp && !resolvedAppId) {
            throw new BadRequestException(`Unknown app "${chefuApp}".`);
        }
        return resolvedAppId || 'root';
    }
    protected getFirebaseWebApiKey() {
        const apiKey = process.env.FIREBASE_WEB_API_KEY || process.env.FIREBASE_API_KEY;
        if (!apiKey) {
            throw new InternalServerErrorException('Firebase web API key is not configured.');
        }
        return apiKey;
    }
    protected async exchangeCustomTokenForIdToken(customToken: string) {
        const apiKey = this.getFirebaseWebApiKey();
        const response = await authUpstreamFetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${encodeURIComponent(apiKey)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: customToken, returnSecureToken: true }),
        });
        const result = (await response.json().catch(() => ({}))) as {
            idToken?: string;
            error?: {
                message?: string;
            };
        };
        if (!response.ok || !result.idToken) {
            this.logger.error(JSON.stringify({
                event: 'firebase_custom_token_exchange_failed',
                statusCode: response.status,
                reason: result.error?.message || 'invalid_response',
            }));
            throw new BadGatewayException('Unable to establish your account session. Please try signing in.');
        }
        return result.idToken;
    }
    protected async getReauthenticationSession(token: string | undefined, uid: string) {
        if (!token || token.length < 32) {
            throw new UnauthorizedException('Confirm your password before continuing.');
        }
        const ref = this.firebaseAdmin.db()
            .collection('auth_reauthentication_sessions')
            .doc(createHash('sha256').update(token).digest('hex'));
        const snapshot = await ref.get();
        const session = snapshot.data() as {
            uid?: string;
            idToken?: string;
            expiresAt?: Timestamp;
        } | undefined;
        if (!session ||
            session.uid !== uid ||
            !session.idToken ||
            (session.expiresAt?.toMillis() || 0) <= Date.now()) {
            throw new UnauthorizedException('Your sign-in confirmation expired. Please confirm again.');
        }
        const decoded = await this.firebaseAdmin.auth().verifyIdToken(session.idToken, true);
        this.assertRecentFirebaseSignIn(decoded.auth_time);
        const user = await this.firebaseAdmin.auth().getUser(uid);
        if (decoded.uid !== uid || user.disabled ||
            ((user.multiFactor?.enrolledFactors.length || 0) > 0 && decoded.firebase?.sign_in_second_factor !== 'totp')) {
            throw new UnauthorizedException('Confirm your authenticator before continuing.');
        }
        return { idToken: session.idToken };
    }
    protected async assertRecentPrimarySession(uid: string, request: Request) {
        const cookie = request.cookies?.[SESSION_COOKIE_NAME];
        const authorization = request.headers.authorization;
        const decoded = cookie
            ? await this.firebaseAdmin.auth().verifySessionCookie(cookie, true)
            : authorization?.startsWith('Bearer ')
                ? await this.firebaseAdmin.auth().verifyIdToken(authorization.slice(7), true) : null;
        if (!decoded || decoded.uid !== uid)
            throw new UnauthorizedException('Sign in again before trusting this browser.');
        this.assertRecentFirebaseSignIn(decoded.auth_time);
    }
    protected getClearCookieOptionsList() {
        const cookieDomain = process.env.NODE_ENV === 'production'
            ? process.env.AUTH_COOKIE_DOMAIN || undefined
            : undefined;
        return [
            {
                path: '/',
                domain: cookieDomain,
            },
            {
                path: '/',
            },
        ];
    }
}
