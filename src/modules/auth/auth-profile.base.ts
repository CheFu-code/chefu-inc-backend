import { BadRequestException } from '@nestjs/common';
import { Request, Response } from 'express';
import { FieldValue } from 'firebase-admin/firestore';
import { detectRequestCountry } from '../../common/country-detection';
import { FirebaseDecodedToken, ProfilePictureUpdate, ProfileUpdateBody } from './auth-controller.types';
import { AuthCoreBase } from './auth-core.base';
import { readAuthUserProfile } from './auth-user-profile';
import { TRUSTED_DEVICE_CHALLENGE_COOKIE_NAME } from './auth.controller.base.shared';
import { phoneContact } from './phone-contact';
import { ACCOUNT_SESSION_SLOT_COUNT, accountSessionSlotCookieName, accountSessionSlotMetaCookieName, SESSION_COOKIE_NAME, SESSION_META_COOKIE_NAME } from './session.constants';
import { sharedGender } from './shared-profile';
export class AuthProfileBase extends AuthCoreBase {
    protected clearSessionCookies(response: Response) {
        for (const options of this.getClearCookieOptionsList()) {
            response.clearCookie(SESSION_COOKIE_NAME, options);
            response.clearCookie(SESSION_META_COOKIE_NAME, options);
            for (let slot = 0; slot < ACCOUNT_SESSION_SLOT_COUNT; slot++) {
                response.clearCookie(accountSessionSlotCookieName(slot), options);
                response.clearCookie(accountSessionSlotMetaCookieName(slot), options);
            }
            response.clearCookie(TRUSTED_DEVICE_CHALLENGE_COOKIE_NAME, options);
            response.cookie(SESSION_COOKIE_NAME, '', {
                ...options,
                expires: new Date(0),
                maxAge: 0,
            });
            response.cookie(SESSION_META_COOKIE_NAME, '', {
                ...options,
                expires: new Date(0),
                maxAge: 0,
            });
            for (let slot = 0; slot < ACCOUNT_SESSION_SLOT_COUNT; slot++) {
                response.cookie(accountSessionSlotCookieName(slot), '', {
                    ...options,
                    expires: new Date(0),
                    maxAge: 0,
                });
                response.cookie(accountSessionSlotMetaCookieName(slot), '', {
                    ...options,
                    expires: new Date(0),
                    maxAge: 0,
                });
            }
        }
    }
    protected clearCurrentSessionCookies(response: Response) {
        for (const options of this.getClearCookieOptionsList()) {
            for (const name of [SESSION_COOKIE_NAME, SESSION_META_COOKIE_NAME]) {
                response.clearCookie(name, options);
                response.cookie(name, '', {
                    ...options,
                    expires: new Date(0),
                    maxAge: 0,
                });
            }
        }
    }
    protected normalizeEmailPreferences(value: unknown) {
        const prefs = value && typeof value === 'object' && !Array.isArray(value)
            ? (value as Record<string, unknown>)
            : {};
        return {
            activity: prefs.activity === true,
            general: prefs.general === true,
            marketing: prefs.marketing === true,
            security: prefs.security !== false,
        };
    }
    protected normalizePrivacy(value: unknown) {
        const privacy = value && typeof value === 'object' && !Array.isArray(value)
            ? (value as Record<string, unknown>)
            : {};
        return {
            publicProfile: privacy.publicProfile === true,
            showCountry: privacy.showCountry !== false,
        };
    }
    protected normalizePrivacyUpdates(value: unknown) {
        const privacy = value && typeof value === 'object' && !Array.isArray(value)
            ? (value as Record<string, unknown>)
            : {};
        const updates: Record<string, boolean> = {};
        for (const key of [
            'publicProfile',
            'showCountry',
        ]) {
            if (typeof privacy[key] === 'boolean') {
                updates[key] = privacy[key] as boolean;
            }
        }
        return updates;
    }
    protected hasUnsafeUrlCharacters(value: string) {
        return (/%(?:00|0a|0d|5c)/i.test(value) ||
            Array.from(value).some(character => character === '\\' || character.charCodeAt(0) < 0x20));
    }
    protected isLocalDevelopmentUrl(url: URL) {
        return (url.protocol === 'http:' &&
            (url.hostname === 'localhost' || url.hostname === '127.0.0.1'));
    }
    protected normalizeProfilePictureUrl(value: unknown) {
        if (value === null || value === undefined)
            return '';
        if (typeof value !== 'string') {
            throw new BadRequestException('Profile picture must be a URL string.');
        }
        const trimmed = value.trim();
        if (!trimmed)
            return '';
        if (trimmed.length > 2048) {
            throw new BadRequestException('Profile picture URL must be 2048 characters or less.');
        }
        if (this.hasUnsafeUrlCharacters(trimmed)) {
            throw new BadRequestException('Profile picture URL contains unsafe characters.');
        }
        let url: URL;
        try {
            url = new URL(trimmed);
        }
        catch {
            throw new BadRequestException('Profile picture must be a valid URL.');
        }
        if (url.username || url.password || url.hash) {
            throw new BadRequestException('Profile picture URL must not include credentials or fragments.');
        }
        if (url.protocol !== 'https:' && !this.isLocalDevelopmentUrl(url)) {
            throw new BadRequestException('Profile picture URL must use HTTPS.');
        }
        return url.toString();
    }
    protected normalizeProfilePictureUpdate(body: ProfileUpdateBody): ProfilePictureUpdate {
        const fields = ['profilePicture', 'photoURL', 'avatarUrl'] as const;
        const providedValues = fields
            .filter(field => Object.prototype.hasOwnProperty.call(body, field))
            .map(field => this.normalizeProfilePictureUrl(body[field]));
        if (providedValues.length === 0) {
            return {
                shouldUpdate: false,
                value: '',
            };
        }
        if (new Set(providedValues).size > 1) {
            throw new BadRequestException('Profile picture fields must resolve to the same URL.');
        }
        return {
            shouldUpdate: true,
            value: providedValues[0] || '',
        };
    }
    protected normalizeFirebaseProfilePicture(decodedToken: FirebaseDecodedToken) {
        const token = decodedToken as FirebaseDecodedToken & {
            photoURL?: unknown;
            picture?: unknown;
        };
        try {
            return this.normalizeProfilePictureUrl(token.picture ?? token.photoURL);
        }
        catch {
            return '';
        }
    }
    protected stringValue(value: unknown) {
        return typeof value === 'string' ? value : '';
    }
    protected numberValue(value: unknown, fallback: number) {
        const number = Number(value);
        return Number.isFinite(number) ? number : fallback;
    }
    protected enumValue<T extends string>(value: unknown, allowed: T[]) {
        return allowed.includes(value as T) ? (value as T) : null;
    }
    protected timestampToIso(value: unknown) {
        if (value &&
            typeof value === 'object' &&
            'toDate' in value &&
            typeof (value as {
                toDate?: unknown;
            }).toDate === 'function') {
            return (value as {
                toDate: () => Date;
            }).toDate().toISOString();
        }
        return null;
    }
    protected normalizeAppProfileSummary(apps: unknown) {
        if (!apps || typeof apps !== 'object' || Array.isArray(apps)) {
            return {};
        }
        return Object.fromEntries(Object.entries(apps as Record<string, Record<string, unknown>>).map(([appId, app]) => [
            appId,
            {
                enabled: app?.enabled !== false,
                firstSeenAt: this.timestampToIso(app?.firstSeenAt),
                lastSeenAt: this.timestampToIso(app?.lastSeenAt),
            },
        ]));
    }
    protected async getUserProfile(email?: string, request?: Request) {
        if (!email) {
            return {
                fullname: '',
                gender: null,
                firstName: '',
                lastName: '',
                whatsappAvailable: false,
                profilePicture: '',
                bio: '',
                website: '',
                location: '',
                country: '',
                countryCode: '',
                detectedCountryCode: '',
                detectedCountrySource: '',
                detectedCountryUpdatedAt: null,
                createdAt: null,
                lastLoginAt: null,
                language: 'en',
                privacy: this.normalizePrivacy(null),
                onboardingComplete: false,
                appGuideComplete: false,
                subscriptionStatus: 'free',
                member: false,
                emailPreferences: this.normalizeEmailPreferences(null),
                roles: [],
                securityEmailsEnabled: true,
                apps: {},
            };
        }
        const data = await readAuthUserProfile(this.firebaseAdmin, email, request);
        const fullname = this.stringValue(data.fullname);
        const roles = data.roles;
        const emailPreferences = this.normalizeEmailPreferences(data.emailPreferences);
        return {
            fullname,
            gender: sharedGender(data.gender) ?? null,
            firstName: this.stringValue(data.firstName),
            lastName: this.stringValue(data.lastName),
            ...phoneContact(data),
            whatsappAvailable: data.whatsappAvailable === true,
            website: this.stringValue(data.website),
            location: this.stringValue(data.location),
            profilePicture: this.stringValue(data.profilePicture),
            avatarUrl: this.stringValue(data.avatarUrl) || this.stringValue(data.profilePicture),
            bio: this.stringValue(data.bio),
            country: data.country && typeof data.country === 'object' && !Array.isArray(data.country)
                ? {
                    code: this.stringValue((data.country as Record<string, unknown>).code),
                    name: this.stringValue((data.country as Record<string, unknown>).name),
                }
                : { code: this.stringValue(data.countryCode), name: this.stringValue(data.countryName) },
            countryCode: this.stringValue(data.countryCode),
            countryName: this.stringValue(data.countryName),
            addressStreet: this.stringValue(data.addressStreet),
            addressCity: this.stringValue(data.addressCity),
            addressPostalCode: this.stringValue(data.addressPostalCode),
            storeName: this.stringValue(data.storeName),
            storeDescription: this.stringValue(data.storeDescription),
            detectedCountryCode: this.stringValue(data.detectedCountryCode),
            detectedCountrySource: this.stringValue(data.detectedCountrySource),
            detectedCountryUpdatedAt: this.timestampToIso(data.detectedCountryUpdatedAt),
            createdAt: this.timestampToIso(data.createdAt),
            lastLoginAt: this.timestampToIso(data.lastLoginAt),
            language: this.stringValue(data.language) || 'en',
            privacy: this.normalizePrivacy(data.privacy),
            onboardingComplete: data.onboardingComplete === true,
            appGuideComplete: data.appGuideComplete === true,
            subscriptionStatus: this.stringValue(data.subscriptionStatus) || 'free',
            member: data.member === true,
            emailPreferences,
            roles: Array.isArray(roles) ? roles.map(String) : [],
            securityEmailsEnabled: emailPreferences.security !== false,
            apps: this.normalizeAppProfileSummary(data?.apps),
        };
    }
    protected getDetectedCountry(request?: Request) {
        return detectRequestCountry(request);
    }
    protected serverDetectedCountryUpdates(request?: Request) {
        const detectedCountry = this.getDetectedCountry(request);
        if (!detectedCountry)
            return {};
        return {
            detectedCountryCode: detectedCountry.code,
            detectedCountrySource: detectedCountry.source,
            detectedCountryUpdatedAt: FieldValue.serverTimestamp(),
        };
    }
}
