import { createHash } from 'node:crypto';
import bcrypt from 'bcrypt';
import { AppsService } from '../apps/apps.service';
import { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';
import { OAuthService } from './oauth.service';
import { oauthMemory } from './oauth-memory.testing';

export type CostClient = 'built-in' | 'dynamic-public' | 'dynamic-confidential';
export const fixtureHash = (value: string) => createHash('sha256').update(value).digest('hex');
// Fast test-only hashes; production client-secret hashing remains bcrypt cost 12.
export const fixtureSecretHash = (value: string) => bcrypt.hash(value, 4);

// Count actual AppsService + grant operations. HTTP middleware, Firebase RPCs,
// signing CPU, optional DPoP and real Firestore transaction retries are excluded.
export function oauthCostFixture(kind: CostClient = 'built-in') {
  const uid = 'audit-user', email = 'audit@example.test';
  const clientId = kind === 'built-in' ? 'cloudence-mobile' : 'audit-web';
  const appId = kind === 'built-in' ? 'cloudence' : 'audit-app';
  const redirectUri = 'https://myaccount.chefu.co.za/sso-callback';
  const verifier = 'a'.repeat(43), code = 'synthetic-code', raw = 'synthetic-refresh';
  const now = Date.now(), authTime = Math.floor(now / 1000);
  const appKey = `oauth_apps/${clientId}`;
  const rows: Record<string, Record<string, unknown>> = {
    [`users/${email}`]: { uid, email, fullname: 'Audit User', roles: ['user'], apps: {} },
    [`oauth_authorization_codes/${fixtureHash(code)}`]: {
      appId, clientId, authTime, email, uid, name: 'Audit User', redirectUri,
      codeChallenge: createHash('sha256').update(verifier).digest('base64url'),
      codeChallengeMethod: 'S256', scopes: ['openid', 'profile', 'email'], nonce: 'original-nonce',
      issuedAt: now, expiresAt: now + 60_000, usedAt: null,
    },
    [`oauth_refresh_tokens/${fixtureHash(raw)}`]: {
      appId, clientId, authTime, email, uid, familyId: 'fixture-family', generation: 0,
      tokenHash: fixtureHash(raw), roles: ['user'], scopes: ['openid', 'profile', 'email'],
      expiresAt: now + 60_000, usedAt: null, revokedAt: null,
    },
  };
  if (kind !== 'built-in') rows[appKey] = {
    client_id: clientId, app_id: appId, name: 'Audit App', status: 'approved', registry_version: 1,
    client_type: kind === 'dynamic-confidential' ? 'confidential' : 'public',
    redirect_uris: [redirectUri], allowed_scopes: ['openid', 'profile', 'email'],
    active_secret_version: 'v1',
  };
  if (kind === 'dynamic-confidential') rows[`oauth_app_secrets/${clientId}:v1`] = {
    client_id: clientId, secret_hash: '$2b$04$QwIXsboh5ceC4dii2S7riOuVmlUCZYk3PlXfOYUlYLgAuioZiTDpO',
  };
  const memory = oauthMemory(rows);
  const firebase = { db: () => memory.db } as unknown as FirebaseAdminService;
  const apps = new AppsService(firebase);
  const service: any = Object.create(OAuthService.prototype);
  let sequence = 0;
  Object.assign(service, {
    firebaseAdmin: firebase, appsService: apps, logger: { log() {}, warn() {} },
    issuer: 'https://api.chefu.co.za', accountUrl: 'https://myaccount.chefu.co.za',
    authorizationCodeTtlMs: 300_000, tokenTtlSeconds: 3600,
    mobileRefreshTokenTtlMs: 15 * 86400_000, refreshTokenTtlMs: 30 * 86400_000,
    persistentMobileClientIds: new Set(['cloudence-mobile']), issueRefreshTokens: true,
    dpopRequired: false, jarmRequired: false, m2mClients: new Map(),
    randomToken: () => `synthetic-output-${++sequence}`, signJwt: () => 'synthetic-access',
  });
  const request = (): any => ({ method: 'POST', path: '/oauth/token', originalUrl: '/oauth/token',
    headers: {}, ip: '127.0.0.1', cookies: {} });
  const credentials = kind === 'dynamic-confidential' ? { client_secret: 'fixture-secret' } : {};
  return {
    ...memory, service, firebase, apps, clientId, appId, appKey, request, code, raw, verifier, redirectUri,
    codeBody: { grant_type: 'authorization_code', client_id: clientId, code, redirect_uri: redirectUri,
      code_verifier: verifier, ...credentials },
    refreshBody: { grant_type: 'refresh_token', client_id: clientId, refresh_token: raw, ...credentials },
  };
}
