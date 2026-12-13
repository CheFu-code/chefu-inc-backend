import { BadRequestException } from '@nestjs/common';
import { normalizeAcquisition, type RegistrationAcquisition } from './registration-acquisition';

export type RegistrationMetadata = {
    registrationAppId?: string;
    registrationPlatform?: 'web' | 'mobile' | 'unknown';
    registrationClientId?: string;
    registrationOs?: 'android' | 'ios';
    registrationSource?: 'web' | 'android' | 'ios' | 'desktop';
    registrationVersion?: string;
    deviceType?: 'mobile' | 'tablet' | 'desktop';
    preferredLanguage?: string;
    timezone?: string;
    acquisition?: RegistrationAcquisition;
};

// Informational client context only. Never use these values for access decisions.
export function normalizeRegistrationMetadata(value: unknown): RegistrationMetadata | undefined {
    if (value === undefined) return undefined;
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new BadRequestException('Invalid registration metadata.');
    }
    const input = value as Record<string, unknown>;
    const result: RegistrationMetadata = {};
    const acquisition = normalizeAcquisition(input.acquisition);
    if (acquisition) result.acquisition = acquisition;
    for (const key of ['registrationSource', 'registrationVersion', 'deviceType', 'preferredLanguage', 'timezone'] as const) {
        const raw = input[key];
        if (raw === undefined) continue;
        if (typeof raw !== 'string' || !raw.trim() || raw.length > 100) {
            throw new BadRequestException(`Invalid registration metadata: ${key}.`);
        }
        const text = raw.trim();
        switch (key) {
            case 'registrationSource':
                if (!['web', 'android', 'ios', 'desktop'].includes(text)) {
                    throw new BadRequestException('Invalid registration source.');
                }
                result.registrationSource = text as RegistrationMetadata['registrationSource'];
                break;
            case 'deviceType':
                if (!['mobile', 'tablet', 'desktop'].includes(text)) {
                    throw new BadRequestException('Invalid registration device type.');
                }
                result.deviceType = text as RegistrationMetadata['deviceType'];
                break;
            case 'registrationVersion':
                if (!/^\d+\.\d+\.\d+(?:-[\da-zA-Z.-]+)?(?:\+[\da-zA-Z.-]+)?$/.test(text)) {
                    throw new BadRequestException('Invalid registration version.');
                }
                result.registrationVersion = text;
                break;
            case 'preferredLanguage':
                try {
                    result.preferredLanguage = Intl.getCanonicalLocales(text)[0];
                } catch {
                    throw new BadRequestException('Invalid registration language.');
                }
                break;
            case 'timezone':
                try {
                    new Intl.DateTimeFormat('en', { timeZone: text });
                    result.timezone = text;
                } catch {
                    throw new BadRequestException('Invalid registration timezone.');
                }
        }
    }
    return Object.keys(result).length ? result : undefined;
}
