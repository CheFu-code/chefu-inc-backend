import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveRegistrationOrigin } from './registration-origin';
import { CHEFU_APPS, CHEFU_OAUTH_CLIENTS } from '../apps/app-registry';

const apps = {
    policy: async (appId: string) => {
        const app = CHEFU_APPS.find(app => app.id === appId);
        return app ? { ...app, clients: [] } : null;
    },
    resolveOauthClient: async (id?: string) => CHEFU_OAUTH_CLIENTS.find(client => client.id === id) || null,
};
function authorize(id = 'cloudence-mobile') {
    const client = CHEFU_OAUTH_CLIENTS.find(client => client.id === id)!;
    const issuer = process.env.OAUTH_ISSUER || process.env.PUBLIC_API_BASE_URL || process.env.RENDER_EXTERNAL_URL || 'https://api.chefu.co.za';
    const url = new URL(`${issuer.replace(/\/$/, '')}/oauth/authorize`);
    url.search = new URLSearchParams({ client_id: id, redirect_uri: client.redirectUris[0], response_type: 'code', code_challenge_method: 'S256' }).toString();
    return url;
}

void test('Cloudence mobile registration is identified by its registered OAuth client, independently of browser device', async () => {
    assert.deepEqual(await resolveRegistrationOrigin('cloudence', authorize().href, apps), {
        registrationAppId: 'cloudence', registrationPlatform: 'mobile', registrationClientId: 'cloudence-mobile',
    });
});

void test('Cloudence web registration uses its registered web destination or OAuth client', async () => {
    assert.deepEqual(await resolveRegistrationOrigin('cloudence', 'https://cloudence.chefu.co.za/dashboard', apps), {
        registrationAppId: 'cloudence', registrationPlatform: 'web',
    });
    assert.deepEqual(await resolveRegistrationOrigin('cloudence', authorize('cloudence-web').href, apps), {
        registrationAppId: 'cloudence', registrationPlatform: 'web', registrationClientId: 'cloudence-web',
    });
});

void test('records Android and iOS separately without treating an Android web signup as mobile', async () => {
    const android = await resolveRegistrationOrigin('cloudence', authorize().href, apps, 'Mozilla/5.0 (Linux; Android 15)');
    assert.equal(android.registrationOs, 'android');
    assert.equal(android.registrationClientId, 'cloudence-mobile');
    const ios = await resolveRegistrationOrigin('cloudence', authorize().href, apps, 'Mozilla/5.0 (iPhone; CPU iPhone OS 18)');
    assert.equal(ios.registrationOs, 'ios');
    const web = await resolveRegistrationOrigin('cloudence', authorize('cloudence-web').href, apps, 'Mozilla/5.0 (Linux; Android 15)');
    assert.equal(web.registrationPlatform, 'web');
    assert.equal(web.registrationClientId, 'cloudence-web');
});

void test('missing, unregistered, mismatched and tampered destinations remain unknown', async () => {
    const wrongCallback = authorize(); wrongCallback.searchParams.set('redirect_uri', 'attacker://callback');
    const wrongApp = authorize('quantum-mobile');
    const duplicate = authorize(); duplicate.searchParams.append('client_id', 'cloudence-web');
    const foreignIssuer = authorize(); foreignIssuer.hostname = 'attacker.example';
    for (const target of [undefined, '/account', 'invalid', 'https://cloudence.chefu.co.za.attacker.example/dashboard', wrongCallback.href, wrongApp.href, duplicate.href, foreignIssuer.href]) {
        assert.deepEqual(await resolveRegistrationOrigin('cloudence', target, apps), {
            registrationAppId: 'cloudence', registrationPlatform: 'unknown',
        });
    }
});
