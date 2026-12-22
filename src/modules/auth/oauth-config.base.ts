import { Inject, Injectable, Logger } from '@nestjs/common';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, KeyObject } from 'node:crypto';
import { RuntimeLimitService } from '../../common/runtime-limit.service';
import { AppsService } from '../apps/apps.service';
import { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';
import { SecurityEventsService } from './security-events.service';
import { assertOAuthSigningKey } from './oauth-signing-key';

import type { SigningKeyStatus, SigningKey, M2mClient, NodeJsonWebKey } from './oauth.types';

@Injectable()
export class OAuthConfigBase {
  protected readonly mobileRefreshTokenTtlMs = 15 * 24 * 60 * 60 * 1000;

  protected readonly persistentMobileClientIds = new Set(['quantum-mobile', 'liftwise-mobile', 'shopyethu-mobile', 'cloudence-mobile']);

  protected readonly logger = new Logger('OAuthService');

  protected readonly issuer = this.cleanUrl(
    process.env.OAUTH_ISSUER ||
    process.env.PUBLIC_API_BASE_URL ||
    process.env.RENDER_EXTERNAL_URL ||
    'https://api.chefu.co.za',
  );

  protected readonly accountUrl = this.cleanUrl(
    process.env.CHEFU_ACCOUNT_URL || 'https://chefu.co.za',
  );

  protected readonly clockSkewSeconds = this.safeNumber(
    process.env.OAUTH_CLOCK_SKEW_SECONDS,
    60,
    0,
    300,
  );

  protected readonly tokenTtlSeconds = this.safeNumber(
    process.env.OAUTH_TOKEN_TTL_SECONDS,
    3600,
    300,
    24 * 60 * 60,
  );

  protected readonly authorizationCodeTtlMs = this.safeNumber(
    process.env.OAUTH_CODE_TTL_MS,
    5 * 60 * 1000,
    60 * 1000,
    10 * 60 * 1000,
  );

  protected readonly refreshTokenTtlMs =
    this.safeNumber(
      process.env.OAUTH_REFRESH_TOKEN_TTL_DAYS,
      30,
      1,
      90,
    ) *
    24 *
    60 *
    60 *
    1000;

  protected readonly issueRefreshTokens =
    process.env.OAUTH_ENABLE_REFRESH_TOKENS === 'true';

  protected readonly fapiEnforced = process.env.OAUTH_FAPI_ENFORCED === 'true';

  protected readonly dpopRequired =
    process.env.OAUTH_DPOP_REQUIRED === 'true' || this.fapiEnforced;

  protected readonly jarmRequired =
    process.env.OAUTH_JARM_REQUIRED === 'true' || this.fapiEnforced;

  protected readonly jarmTtlSeconds = this.safeNumber(
    process.env.OAUTH_JARM_TTL_SECONDS,
    60,
    30,
    300,
  );

  protected readonly internalTokenTtlSeconds = this.safeNumber(
    process.env.OAUTH_INTERNAL_TOKEN_TTL_SECONDS,
    300,
    60,
    3600,
  );

  protected readonly signingKeys: SigningKey[];

  protected readonly m2mClients = this.parseM2mClients();

  constructor(
    @Inject(FirebaseAdminService)
    protected readonly firebaseAdmin: FirebaseAdminService,
    @Inject(AppsService)
    protected readonly appsService: AppsService,
    @Inject(SecurityEventsService)
    protected readonly securityEvents: SecurityEventsService,
    protected readonly runtimeLimits: RuntimeLimitService,
  ) {
    this.signingKeys = this.loadSigningKeys();
  }

  protected activeSigningKey() {
    const active = this.signingKeys.find(key => key.status === 'active');
    if (!active) {
      throw new Error('No active OAuth signing key is configured.');
    }

    return active;
  }

  protected loadSigningKeys(): SigningKey[] {
    const configuredKeys = this.parseSigningKeysJson();
    if (configuredKeys.length > 0) return configuredKeys;
    const configuredPrivateKeyRaw = process.env.OAUTH_PRIVATE_KEY;
    const configuredPrivateKey = this.normalizePrivateKey(configuredPrivateKeyRaw);

    if (configuredPrivateKey) {
      let privateKey: KeyObject;
      try {
        privateKey = createPrivateKey(configuredPrivateKey);
        assertOAuthSigningKey(privateKey);
      } catch (err) {
        this.logger.error(
          JSON.stringify({
            event: 'invalid_oauth_private_key',
            hint: 'OAUTH_PRIVATE_KEY is not a supported PEM or base64-encoded PEM. Ensure it contains a PEM block (-----BEGIN ...-----) or is a base64 encoding of a PEM.',
          }),
        );

        if (process.env.NODE_ENV === 'production') {
          throw new Error('OAUTH_PRIVATE_KEY is invalid in production.');
        }

        // Development-only fallback keeps local setup convenient without weakening production.
        const generatedFallback = generateKeyPairSync('rsa', { modulusLength: 2048 });
        this.logger.warn(
          JSON.stringify({
            event: 'using_ephemeral_oauth_signing_key',
            hint: 'Falling back to an ephemeral RSA key because OAUTH_PRIVATE_KEY could not be loaded. Tokens will be invalid after restart.',
          }),
        );

        return [
          {
            kid: process.env.OAUTH_KEY_ID || 'chefu-oauth-production-key',
            privateKey: generatedFallback.privateKey,
            publicKey: generatedFallback.publicKey,
            status: 'active',
          },
        ];
      }

      return [
        {
          kid: process.env.OAUTH_KEY_ID || 'chefu-oauth-production-key',
          privateKey,
          publicKey: createPublicKey(privateKey),
          status: 'active',
        },
      ];
    }

    if (process.env.NODE_ENV === 'production') {
      throw new Error('OAUTH_PRIVATE_KEY is required in production.');
    }

    const generated = generateKeyPairSync('rsa', { modulusLength: 2048 });
    this.logger.warn(
      'OAUTH_PRIVATE_KEY is not configured. Using an ephemeral signing key; tokens will be invalid after restart.',
    );

    return [
      {
        kid: process.env.OAUTH_KEY_ID || 'chefu-oauth-dev-key',
        privateKey: generated.privateKey,
        publicKey: generated.publicKey,
        status: 'active',
      },
    ];
  }

  protected parseSigningKeysJson(): SigningKey[] {
    const raw = process.env.OAUTH_SIGNING_KEYS_JSON;
    if (!raw?.trim()) return [];

    const parsed = JSON.parse(raw) as Array<{
      kid?: string;
      privateKey?: string;
      status?: SigningKeyStatus;
    }>;
    if (!Array.isArray(parsed) || !parsed.length || parsed.length > 10 ||
        parsed.some(item => !item || typeof item.kid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(item.kid) ||
          typeof item.privateKey !== 'string' || (item.status && !['active', 'next', 'retiring'].includes(item.status))) ||
        new Set(parsed.map(item => item.kid)).size !== parsed.length) {
      throw new Error('Invalid OAuth signing-key configuration.');
    }

    const keys = parsed
      .map(item => {
        if (!item.kid || !item.privateKey) return null;
        const normalized = this.normalizePrivateKey(item.privateKey);
        try {
          const privateKey = createPrivateKey(normalized);
          assertOAuthSigningKey(privateKey);
          return {
            kid: item.kid,
            privateKey,
            publicKey: createPublicKey(privateKey),
            status: item.status || 'next',
          } satisfies SigningKey;
        } catch (err) {
          this.logger.error(
            JSON.stringify({
              event: 'invalid_oauth_signing_key_in_json',
              kid: item.kid,
            }),
          );
          throw new Error('Invalid OAuth signing key.');
        }
      })
      .filter((key): key is SigningKey => Boolean(key));

    if (keys.filter(key => key.status === 'active').length !== 1) {
      throw new Error('OAUTH_SIGNING_KEYS_JSON must contain exactly one active key.');
    }

    return keys;
  }

  protected parseM2mClients() {
    const raw = process.env.OAUTH_M2M_CLIENTS_JSON;
    const clients = new Map<string, M2mClient>();
    if (!raw?.trim()) return clients;

    const parsed = JSON.parse(raw) as Array<{
      allowedAudiences?: string[];
      allowedScopes?: string[];
      id?: string;
      jwks?: { keys?: NodeJsonWebKey[] };
      rateLimitPerMinute?: number;
    }>;

    for (const item of parsed) {
      if (!item.id || !item.jwks?.keys?.length) continue;
      clients.set(item.id, {
        allowedAudiences: (item.allowedAudiences || [this.issuer]).map(String),
        allowedScopes: (item.allowedScopes || []).map(String),
        id: item.id,
        jwks: { keys: item.jwks.keys },
        rateLimitPerMinute: this.safeNumber(
          String(item.rateLimitPerMinute || ''),
          120,
          1,
          10_000,
        ),
      });
    }

    return clients;
  }

  protected normalizePrivateKey(raw?: string) {
    if (!raw) return '';
    let key = String(raw).trim();

    // Strip surrounding quotes if accidentally included
    if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) {
      key = key.slice(1, -1);
    }

    // Replace escaped newlines (as commonly stored in env vars) with real newlines
    key = key.replace(/\\n/g, '\n');

    // If header and footer are present on one line with the base64 body,
    // reflow the body into 64-char lines so OpenSSL accepts it.
    const singleLinePem = key.match(/(-----BEGIN [A-Z ]+-----)\s*([A-Za-z0-9+/=]+)\s*(-----END [A-Z ]+-----)/s);
    if (singleLinePem) {
      const header = singleLinePem[1];
      const body = singleLinePem[2].replace(/\s+/g, '');
      const footer = singleLinePem[3];
      const reflowed = body.match(/.{1,64}/g)?.join('\n') || body;
      return `${header}\n${reflowed}\n${footer}\n`;
    }

    // If the value looks like base64 of a PEM, attempt to decode it
    if (!/-----BEGIN [A-Z ]+-----/.test(key)) {
      try {
        const decoded = Buffer.from(key, 'base64').toString('utf8');
        if (/-----BEGIN [A-Z ]+-----/.test(decoded)) {
          return decoded;
        }
      } catch {
        // ignore and return original
      }
    }

    return key;
  }

  protected randomToken(bytes: number) {
    return this.base64Url(randomBytes(bytes));
  }

  protected hash(value: string) {
    return createHash('sha256').update(value).digest('hex');
  }

  protected base64UrlJson(value: unknown) {
    return this.base64Url(Buffer.from(JSON.stringify(value)));
  }

  protected base64Url(value: Buffer) {
    return value.toString('base64url');
  }

  protected cleanUrl(value: string) {
    return value.replace(/\/$/, '');
  }

  protected safeNumber(
    value: string | undefined,
    fallback: number,
    minimum: number,
    maximum: number,
  ) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return fallback;

    return Math.min(Math.max(Math.round(parsed), minimum), maximum);
  }
}
