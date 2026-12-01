export const TRUSTED_DEVICE_COOKIE_NAME = 'chefu_trusted_device';
export const TRUSTED_DEVICE_CHALLENGE_COOKIE_NAME = 'chefu_trusted_device_challenge';
export const TRUSTED_DEVICE_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const TRUSTED_DEVICE_CHALLENGE_TTL_MS = 10 * 60 * 1000;
export const TRUSTED_DEVICE_CODE_MAX_ATTEMPTS = 5;
export const TRUSTED_DEVICE_EMAIL_SEND_COOLDOWNS_MS = [0, 60000, 150000, 300000];
export const TRUSTED_DEVICE_EMAIL_MAX_SENDS_PER_DAY = 4;
export function decodeJwtPayload(token: string) {
    const [, payload] = token.split('.');
    if (!payload)
        return null;
    try {
        return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
            aud?: string;
            iss?: string;
            sub?: string;
            auth_time?: number;
            iat?: number;
            exp?: number;
            picture?: string;
            chefu_auth_provider?: string;
            firebase?: {
                sign_in_provider?: string;
                sign_in_second_factor?: string;
            };
        };
    }
    catch {
        return null;
    }
}
