import { BadRequestException, Body, ConflictException, HttpCode, Patch, Post, Req, Res, UnauthorizedException, UseGuards } from '@nestjs/common';
import { Request, Response } from 'express';
import { FieldValue } from 'firebase-admin/firestore';
import { auditRequestContext, hashForAudit } from '../../common/security-audit';
import { AdminGuard } from './admin.guard';
import { ProfileUpdateBody } from './auth-controller.types';
import { AuthFactorRoutes } from './auth-factor.routes';
import { AuthGuard } from './auth.guard';
import { AuthenticatedUser } from './authenticated-user';
import { saveContactProfile } from './phone-contact';
import { AccountSecurityActivityType } from './security-events.service';
import { SESSION_META_COOKIE_NAME } from './session.constants';
import { sharedGender } from './shared-profile';
export { ACCOUNT_DELETION_CHALLENGE_COOKIE_NAME, ACCOUNT_DELETION_CODE_TTL_MS, ACCOUNT_DELETION_MAX_EMAILS_PER_DAY, ACCOUNT_DELETION_PROOF_TTL_MS, ACCOUNT_DELETION_SEND_COOLDOWNS_MS } from './auth-security.routes.shared';
export abstract class AuthSecurityRoutes extends AuthFactorRoutes {
    @Post('security-activity')
    @UseGuards(AuthGuard)
    @HttpCode(200)
    async recordSecurityActivity(
    @Req()
    request: Request & {
        user?: AuthenticatedUser;
    },
    @Body()
    body: {
        eventType?: unknown;
    }) {
        const user = request.user;
        if (!user?.email || !user.uid) {
            throw new UnauthorizedException('Authenticated user missing from request.');
        }
        if (body.eventType !== 'password_changed' &&
            body.eventType !== 'password_reset_email_sent' &&
            body.eventType !== 'mfa_enabled' &&
            body.eventType !== 'mfa_disabled') {
            throw new BadRequestException('Unsupported security activity.');
        }
        const eventType = body.eventType as AccountSecurityActivityType;
        if (eventType === 'mfa_enabled' || eventType === 'mfa_disabled') {
            const authUser = await this.firebaseAdmin.auth().getUser(user.uid);
            const mfaEnabled = (authUser.multiFactor?.enrolledFactors.length || 0) > 0;
            if ((eventType === 'mfa_enabled' && !mfaEnabled) ||
                (eventType === 'mfa_disabled' && mfaEnabled)) {
                throw new BadRequestException('The reported MFA change is not active.');
            }
        }
        return this.securityEvents.recordAccountActivity({
            uid: user.uid,
            email: user.email,
            eventType,
        });
    }
    @Post('security-events/revoke')
    @UseGuards(AuthGuard, AdminGuard)
    async revokeSubjectSessions(
    @Req()
    request: Request & {
        user?: AuthenticatedUser;
    },
    @Body()
    body: {
        email?: string;
        reason?: string;
        uid?: string;
    }) {
        const uid = typeof body?.uid === 'string' ? body.uid.trim() : '';
        const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
        if ((!uid && !email) || uid.length > 128 || email.length > 254 ||
            (body.reason !== undefined && (typeof body.reason !== 'string' || body.reason.length > 120))) {
            throw new BadRequestException('Provide a valid account and revocation reason.');
        }
        const auth = this.firebaseAdmin.auth();
        const target = uid ? await auth.getUser(uid) : await auth.getUserByEmail(email);
        if (email && target.email?.toLowerCase() !== email) throw new BadRequestException('Account identifiers do not match.');
        await auth.revokeRefreshTokens(target.uid);
        const event = await this.securityEvents.publishSubjectRevocation({
            actor: request.user?.uid || request.user?.email || 'admin',
            email: target.email,
            reason: body.reason || 'admin_session_terminated',
            uid: target.uid,
        });
        this.logger.warn(JSON.stringify({
            event: 'security_subject_revoked',
            actorHash: hashForAudit(request.user?.uid || request.user?.email),
            reason: body.reason || 'admin_session_terminated',
            targetEmailHash: hashForAudit(body.email),
            targetUidHash: hashForAudit(body.uid),
            ...auditRequestContext(request),
        }));
        return event;
    }
    @Patch('profile')
    @UseGuards(AuthGuard)
    async updateCurrentUserProfile(
    @Req()
    request: Request & {
        user?: AuthenticatedUser;
    },
    @Body()
    body: ProfileUpdateBody,
    @Res({ passthrough: true })
    response: Response) {
        const user = request.user;
        if (!user?.email) {
            throw new UnauthorizedException('Authenticated user missing from request.');
        }
        const updates: Record<string, unknown> = {
            updatedAt: FieldValue.serverTimestamp(),
        };
        const authUpdates: {
            displayName?: string;
            photoURL?: string | null;
        } = {};
        if (body.fullname !== undefined) {
            const name = body.fullname.trim().replace(/\s+/g, ' ');
            if (name.length < 2) {
                throw new BadRequestException('Display name must be at least 2 characters.');
            }
            if (name.length > 80) {
                throw new BadRequestException('Display name must be 80 characters or less.');
            }
            updates.fullname = name;
            updates.name = FieldValue.delete();
            const nameParts = name.split(' ');
            updates.firstName = nameParts[0];
            updates.lastName = nameParts.slice(1).join(' ');
            authUpdates.displayName = name;
        }
        if (body.firstName !== undefined || body.lastName !== undefined) {
            const firstName = (body.firstName || '').trim().replace(/\s+/g, ' ');
            const lastName = (body.lastName || '').trim().replace(/\s+/g, ' ');
            if (!firstName || !lastName) {
                throw new BadRequestException('First name and last name are required.');
            }
            const fullname = `${firstName} ${lastName}`;
            updates.firstName = firstName;
            updates.lastName = lastName;
            updates.fullname = fullname;
            updates.name = FieldValue.delete();
            authUpdates.displayName = fullname;
        }
        if (body.gender !== undefined) {
            const gender = sharedGender(body.gender);
            if (!gender)
                throw new BadRequestException('Gender must be a non-empty value of 80 characters or less.');
            updates.gender = gender;
        }
        if (body.bio !== undefined) {
            const bio = body.bio.trim();
            if (bio.length > 280) {
                throw new BadRequestException('Bio must be 280 characters or less.');
            }
            updates.bio = bio;
        }
        if (body.website !== undefined) {
            const website = body.website.trim();
            if (website.length > 200) {
                throw new BadRequestException('Website must be 200 characters or less.');
            }
            if (website) {
                let parsed: URL;
                try {
                    parsed = new URL(website);
                }
                catch {
                    throw new BadRequestException('Website must be a valid HTTP or HTTPS URL.');
                }
                if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname.includes('.')) {
                    throw new BadRequestException('Website must be a valid HTTP or HTTPS URL.');
                }
            }
            updates.website = website;
        }
        if (body.location !== undefined) {
            const location = body.location.trim();
            if (location.length > 200) {
                throw new BadRequestException('Location must be 200 characters or less.');
            }
            updates.location = location;
        }
        if (body.addressStreet !== undefined) {
            updates.addressStreet = body.addressStreet.trim();
        }
        if (body.addressCity !== undefined) {
            updates.addressCity = body.addressCity.trim();
        }
        if (body.addressPostalCode !== undefined) {
            updates.addressPostalCode = body.addressPostalCode.trim();
        }
        if (body.countryCode !== undefined || body.countryName !== undefined) {
            const code = (body.countryCode || '').trim().toUpperCase();
            const name = (body.countryName || '').trim();
            const country = {
                code: code || undefined,
                name: name || undefined,
            };
            if (country.code || country.name) {
                updates.country = {
                    code: country.code || '',
                    name: country.name || '',
                };
                if (country.code) {
                    updates.countryCode = country.code;
                }
            }
        }
        if (body.storeName !== undefined) {
            updates.storeName = body.storeName.trim();
        }
        if (body.storeDescription !== undefined) {
            updates.storeDescription = body.storeDescription.trim();
        }
        const profilePictureUpdate = this.normalizeProfilePictureUpdate(body);
        if (profilePictureUpdate.shouldUpdate) {
            updates.profilePicture = profilePictureUpdate.value;
            updates.avatarUrl = profilePictureUpdate.value;
            updates.profilePictureSource = 'profile_api';
            updates.profilePictureUpdatedAt = FieldValue.serverTimestamp();
            authUpdates.photoURL = profilePictureUpdate.value || null;
        }
        if (body.emailPreferences?.security !== undefined) {
            updates.emailPreferences = {
                security: true,
            };
        }
        if (body.privacy !== undefined) {
            updates.privacy = this.normalizePrivacyUpdates(body.privacy);
        }
        Object.assign(updates, this.serverDetectedCountryUpdates(request));
        if (Object.keys(authUpdates).length > 0) {
            try {
                await this.firebaseAdmin.auth().updateUser(user.uid, authUpdates);
            }
            catch (error) {
                const code = typeof error === 'object' &&
                    error !== null &&
                    'code' in error &&
                    typeof error.code === 'string'
                    ? error.code
                    : '';
                if (code === 'auth/phone-number-already-exists') {
                    throw new ConflictException('That phone number is already linked to another account.');
                }
                throw error;
            }
        }
        await saveContactProfile(this.firebaseAdmin, user.email, updates, body.phone);
        const profile = await this.getUserProfile(user.email);
        const meta = this.buildSessionMeta({
            email: user.email,
            name: profile.fullname || profile.firstName || user.email.split('@')[0] || '',
            roles: profile.roles,
            uid: user.uid,
        });
        response.cookie(SESSION_META_COOKIE_NAME, this.sessionSigner.sign(meta), this.getCookieOptions());
        return {
            ok: true,
            user: {
                ...user,
                roles: profile.roles,
                displayName: profile.fullname,
                photoURL: profile.profilePicture || null,
            },
            profile,
        };
    }
}
