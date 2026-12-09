import type { AppsService } from '../apps/apps.service';
import type { RegistrationMetadata } from './registration-metadata';

// Attribute the initiating application, independently of the SSO browser/device.
// Return URLs are inspected only; this never redirects or grants app access.
export async function resolveRegistrationOrigin(
    appId: string,
    returnTo: unknown,
    apps: Pick<AppsService, 'policy' | 'resolveOauthClient'>,
    userAgent?: string,
): Promise<RegistrationMetadata> {
    const unknown: RegistrationMetadata = { registrationAppId: appId, registrationPlatform: 'unknown' };
    if (typeof returnTo !== 'string' || returnTo.length > 8192) return unknown;
    let target: URL;
    try { target = new URL(returnTo); } catch { return unknown; }
    if (target.username || target.password) return unknown;
    const issuer = new URL(process.env.OAUTH_ISSUER || process.env.PUBLIC_API_BASE_URL
        || process.env.RENDER_EXTERNAL_URL || 'https://api.chefu.co.za');
    if (target.origin === issuer.origin && target.pathname === `${issuer.pathname.replace(/\/$/, '')}/oauth/authorize`) {
        if (target.searchParams.getAll('client_id').length !== 1
            || target.searchParams.getAll('redirect_uri').length !== 1
            || target.searchParams.get('response_type') !== 'code'
            || target.searchParams.get('code_challenge_method') !== 'S256') return unknown;
        const client = await apps.resolveOauthClient(target.searchParams.get('client_id') || undefined);
        if (!client || client.appId !== appId || !client.redirectUris.includes(target.searchParams.get('redirect_uri') || '')) return unknown;
        return {
            registrationAppId: appId,
            registrationClientId: client.id,
            registrationPlatform: client.id.endsWith('-mobile') ? 'mobile' : client.id.endsWith('-web') ? 'web' : 'unknown',
            ...(/Android/i.test(userAgent || '') ? { registrationOs: 'android' as const }
                : /iPhone|iPad|iPod/i.test(userAgent || '') ? { registrationOs: 'ios' as const } : {}),
        };
    }
    const policy = await apps.policy(appId);
    return policy?.origins.includes(target.origin)
        ? { registrationAppId: appId, registrationPlatform: 'web' }
        : unknown;
}
