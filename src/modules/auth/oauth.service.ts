import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { Request } from 'express';
import { FieldValue, Transaction } from 'firebase-admin/firestore';
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  createSign,
  createVerify,
  generateKeyPairSync,
  randomBytes,
  timingSafeEqual,
  KeyObject,
} from 'node:crypto';
import {
  auditRequestContext,
  hashForAudit,
} from '../../common/security-audit';
import { RuntimeLimitService } from '../../common/runtime-limit.service';
import { AppsService } from '../apps/apps.service';
import { ChefuOauthClient } from '../apps/app-registry';
import { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';
import { SecurityEventsService } from './security-events.service';
import { SESSION_COOKIE_NAME } from './session.constants';
import { sharedGender } from './shared-profile';
import { readAuthUserProfile } from './auth-user-profile';
import { assertOAuthInput, parseOAuthJwt } from './oauth-input';
import { assertOAuthSigningKey } from './oauth-signing-key';

type OAuthCodeDocument = {
  appId: string;
  authTime: number;
  clientId: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
  email: string;
  expiresAt: number;
  issuedAt: number;
  name?: string;
  nonce?: string | null;
  redirectUri: string;
  scopes: string[];
  uid: string;
  usedAt?: number | null;
};

type RefreshTokenDocument = {
  appId: string;
  authTime?: number;
  clientId: string;
  dpopJkt?: string | null;
  email: string;
  expiresAt: number;
  absoluteExpiresAt?: number;
  familyId: string;
  generation: number;
  name?: string;
  parentTokenHash?: string | null;
  revokedAt?: number | null;
  revokedReason?: string | null;
  roles: string[];
  scopes: string[];
  tokenHash: string;
  uid: string;
  usedAt?: number | null;
};

type TokenClaims = {
  auth_time?: number;
  act?: {
    client_id?: string;
    sub: string;
  };
  aud: string;
  client_id?: string;
  cnf?: {
    jkt: string;
  };
  email?: string;
  exp: number;
  gty?: 'authorization_code' | 'client_credentials' | 'refresh_token' | 'token_exchange';
  iat: number;
  iss: string;
  jti: string;
  nbf: number;
  name?: string;
  nonce?: string;
  roles?: string[];
  scope?: string;
  sub: string;
  typ: 'access_token' | 'id_token' | 'internal_access_token';
  app?: string;
};

export type OAuthAccessTokenClaims = TokenClaims & {
  typ: 'access_token' | 'internal_access_token';
};

type AuthorizeParams = {
  client_id?: string;
  code_challenge?: string;
  code_challenge_method?: string;
  nonce?: string;
  prompt?: string;
  redirect_uri?: string;
  response_mode?: string;
  response_type?: string;
  scope?: string;
  state?: string;
};

type TokenPayload = {
  audience?: string;
  client_assertion?: string;
  client_assertion_type?: string;
  client_id?: string;
  client_secret?: string;
  code?: string;
  code_verifier?: string;
  grant_type?: string;
  redirect_uri?: string;
  refresh_token?: string;
  requested_token_type?: string;
  scope?: string;
  subject_token?: string;
  subject_token_type?: string;
};

type JwtHeader = {
  alg?: unknown;
  jwk?: unknown;
  kid?: unknown;
  typ?: unknown;
};

type JwtValidationPolicy = {
  audience: string;
  typ: TokenClaims['typ'];
};

type SigningKeyStatus = 'active' | 'next' | 'retiring';

type SigningKey = {
  kid: string;
  privateKey: KeyObject;
  publicKey: KeyObject;
  status: SigningKeyStatus;
};

type DpopProof = {
  htm?: unknown;
  htu?: unknown;
  iat?: unknown;
  jti?: unknown;
  ath?: unknown;
};

type DpopVerificationResult = {
  jkt: string;
  jti: string;
};

type M2mClient = {
  allowedAudiences: string[];
  allowedScopes: string[];
  id: string;
  jwks: {
    keys: NodeJsonWebKey[];
  };
  rateLimitPerMinute: number;
};

type NodeJsonWebKey = JsonWebKey & {
  alg?: string;
  kid?: string;
  key_ops?: string[];
  use?: string;
};

@Injectable()
export class OAuthService {
  private readonly mobileRefreshTokenTtlMs = 15 * 24 * 60 * 60 * 1000;
  private readonly persistentMobileClientIds = new Set(['quantum-mobile', 'liftwise-mobile', 'shopyethu-mobile', 'cloudence-mobile']);
  private readonly logger = new Logger(OAuthService.name);
  private readonly issuer = this.cleanUrl(
    process.env.OAUTH_ISSUER ||
    process.env.PUBLIC_API_BASE_URL ||
    process.env.RENDER_EXTERNAL_URL ||
    'https://api.chefu.co.za',
  );
  private readonly accountUrl = this.cleanUrl(
    process.env.CHEFU_ACCOUNT_URL || 'https://chefu.co.za',
  );
  private readonly clockSkewSeconds = this.safeNumber(
    process.env.OAUTH_CLOCK_SKEW_SECONDS,
    60,
    0,
    300,
  );
  private readonly tokenTtlSeconds = this.safeNumber(
    process.env.OAUTH_TOKEN_TTL_SECONDS,
    3600,
    300,
    24 * 60 * 60,
  );
  private readonly authorizationCodeTtlMs = this.safeNumber(
    process.env.OAUTH_CODE_TTL_MS,
    5 * 60 * 1000,
    60 * 1000,
    10 * 60 * 1000,
  );
  private readonly refreshTokenTtlMs =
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
  private readonly issueRefreshTokens =
    process.env.OAUTH_ENABLE_REFRESH_TOKENS === 'true';
  private readonly fapiEnforced = process.env.OAUTH_FAPI_ENFORCED === 'true';
  private readonly dpopRequired =
    process.env.OAUTH_DPOP_REQUIRED === 'true' || this.fapiEnforced;
  private readonly jarmRequired =
    process.env.OAUTH_JARM_REQUIRED === 'true' || this.fapiEnforced;
  private readonly jarmTtlSeconds = this.safeNumber(
    process.env.OAUTH_JARM_TTL_SECONDS,
    60,
    30,
    300,
  );
  private readonly internalTokenTtlSeconds = this.safeNumber(
    process.env.OAUTH_INTERNAL_TOKEN_TTL_SECONDS,
    300,
    60,
    3600,
  );
  private readonly signingKeys: SigningKey[];
  private readonly m2mClients = this.parseM2mClients();

  constructor(
    @Inject(FirebaseAdminService)
    private readonly firebaseAdmin: FirebaseAdminService,
    @Inject(AppsService)
    private readonly appsService: AppsService,
    @Inject(SecurityEventsService)
    private readonly securityEvents: SecurityEventsService,
    private readonly runtimeLimits: RuntimeLimitService,
  ) {
    this.signingKeys = this.loadSigningKeys();
  }

  issuerUrl() {
    return this.issuer;
  }

  metadata() {
    return {
      issuer: this.issuer,
      authorization_endpoint: `${this.issuer}/oauth/authorize`,
      token_endpoint: `${this.issuer}/oauth/token`,
      userinfo_endpoint: `${this.issuer}/oauth/userinfo`,
      jwks_uri: `${this.issuer}/oauth/jwks`,
      authorization_response_iss_parameter_supported: true,
      authorization_signing_alg_values_supported: ['RS256'],
      response_types_supported: ['code'],
      response_modes_supported: this.jarmRequired ? ['jwt'] : ['query', 'jwt'],
      grant_types_supported: [
        'authorization_code',
        'refresh_token',
        'client_credentials',
        'urn:ietf:params:oauth:grant-type:token-exchange',
      ],
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['RS256'],
      token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
      code_challenge_methods_supported: ['S256'],
      dpop_signing_alg_values_supported: ['ES256', 'RS256'],
      require_signed_authorization_response: this.jarmRequired,
      fapi_profile_enforced: this.fapiEnforced,
      scopes_supported: this.supportedScopes(),
      claims_supported: [
        'aud',
        'email',
        'exp',
        'iat',
        'iss',
        'name',
        'nbf',
        'nonce',
        'roles',
        'sub',
      ],
    };
  }

  authorizationServerMetadata() {
    return {
      issuer: this.issuer,
      authorization_endpoint: `${this.issuer}/oauth/authorize`,
      token_endpoint: `${this.issuer}/oauth/token`,
      jwks_uri: `${this.issuer}/oauth/jwks`,
      authorization_response_iss_parameter_supported: true,
      authorization_signing_alg_values_supported: ['RS256'],
      response_types_supported: ['code'],
      response_modes_supported: this.jarmRequired ? ['jwt'] : ['query', 'jwt'],
      grant_types_supported: [
        'authorization_code',
        'refresh_token',
        'client_credentials',
        'urn:ietf:params:oauth:grant-type:token-exchange',
      ],
      token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
      code_challenge_methods_supported: ['S256'],
      dpop_signing_alg_values_supported: ['ES256', 'RS256'],
      require_signed_authorization_response: this.jarmRequired,
      fapi_profile_enforced: this.fapiEnforced,
      scopes_supported: this.supportedScopes(),
    };
  }

  jwks() {
    return {
      keys: this.signingKeys.map(key => ({
        ...(key.publicKey.export({ format: 'jwk' }) as NodeJsonWebKey),
        kid: key.kid,
        use: 'sig',
        alg: 'RS256',
        key_ops: ['verify'],
      })),
    };
  }

  async token(body: TokenPayload, request: Request, dpop?: string) {
    assertOAuthInput(body);
    if (body.grant_type === 'authorization_code') {
      return this.exchangeCode(body, request, dpop);
    }

    if (body.grant_type === 'refresh_token') {
      return this.exchangeRefreshToken(body, request, dpop);
    }

    if (body.grant_type === 'client_credentials') {
      return this.exchangeClientCredentials(body, request);
    }

    if (body.grant_type === 'urn:ietf:params:oauth:grant-type:token-exchange') {
      return this.exchangeSubjectToken(body, request, dpop);
    }

    throw new BadRequestException('Unsupported grant_type.');
  }

  async authorize(params: AuthorizeParams, request: Request) {
    const client = await this.validateAuthorizeParams(params);
    const codeChallenge = params.code_challenge;
    const redirectUri = params.redirect_uri;

    if (!codeChallenge || !redirectUri) {
      throw new BadRequestException('code_challenge and redirect_uri are required.');
    }

    if (params.prompt === 'login' || params.prompt === 'select_account') {
      return { redirectTo: this.buildLoginRedirect(params, client) };
    }
    const decoded = await this.getSessionUser(request);

    if (!decoded) {
      if (params.prompt === 'none') this.redirectError(params, 'login_required', 'Sign-in is required.', client);
      return {
        redirectTo: this.buildLoginRedirect(params, client),
      };
    }

    const profile = await this.firebaseAdmin.db().collection('users').doc(decoded.email || '').get();
    if (profile.data()?.apps?.[client.appId]?.enabled === false) {
      throw new ForbiddenException(`Access to ${client.appId} is suspended.`);
    }

    const scopes = this.resolveScopes(params.scope, client);
    const code = this.randomToken(32);
    const issuedAt = Date.now();
    const expiresAt = issuedAt + this.authorizationCodeTtlMs;

    await this.authorizationCodes().doc(this.hash(code)).set({
      appId: client.appId,
      authTime: decoded.auth_time || Math.floor(issuedAt / 1000),
      clientId: client.id,
      codeChallenge,
      codeChallengeMethod: 'S256',
      createdAt: FieldValue.serverTimestamp(),
      email: decoded.email || '',
      expiresAt,
      issuedAt,
      name: decoded.name || decoded.email?.split('@')[0] || '',
      nonce: params.nonce || null,
      redirectUri,
      scopes,
      uid: decoded.uid,
      usedAt: null,
    });

    this.logger.log(
      JSON.stringify({
        event: 'oauth_authorization_code_issued',
        clientId: client.id,
        appId: client.appId,
        uidHash: hashForAudit(decoded.uid),
        emailHash: hashForAudit(decoded.email),
        scopes,
        ...auditRequestContext(request),
      }),
    );

    return {
      redirectTo: this.buildAuthorizationResponseRedirect({
        client,
        code,
        params,
        redirectUri,
      }),
    };
  }

  private buildAuthorizationResponseRedirect({
    client,
    code,
    params,
    redirectUri,
  }: {
    client: ChefuOauthClient;
    code: string;
    params: AuthorizeParams;
    redirectUri: string;
  }) {
    const redirectUrl = new URL(redirectUri);

    if (this.shouldUseJarm(params)) {
      const now = Math.floor(Date.now() / 1000);
      const responseJwt = this.signJwtPayload({
        aud: client.id,
        client_id: client.id,
        code,
        exp: now + this.jarmTtlSeconds,
        iat: now,
        iss: this.issuer,
        jti: this.randomToken(16),
        nbf: now,
        state: params.state,
      });

      redirectUrl.searchParams.set('response', responseJwt);
      return redirectUrl.toString();
    }

    redirectUrl.searchParams.set('code', code);
    if (params.state) redirectUrl.searchParams.set('state', params.state);
    return redirectUrl.toString();
  }

  private shouldUseJarm(params: AuthorizeParams) {
    return this.jarmRequired || params.response_mode === 'jwt';
  }

  private async exchangeCode(body: TokenPayload, request: Request, dpop?: string) {
    if (body.grant_type !== 'authorization_code') {
      throw new BadRequestException('Only authorization_code grant is supported.');
    }

    if (!body.client_id || !body.code || !body.redirect_uri || !body.code_verifier) {
      throw new BadRequestException(
        'client_id, code, redirect_uri, and code_verifier are required.',
      );
    }

    const client = await this.appsService.resolveOauthClient(body.client_id);
    if (!client) {
      throw new BadRequestException('Unknown OAuth client.');
    }

    const appRecord = await this.appsService.getAppRecord(body.client_id);
    if (appRecord?.client_type === 'confidential') {
      if (!body.client_secret) {
        throw new UnauthorizedException('Client secret is required for this confidential client.');
      }

      const isValidClientSecret = await this.appsService.verifyClientSecret(
        body.client_id,
        body.client_secret,
      );

      if (!isValidClientSecret) {
        throw new UnauthorizedException('Invalid client secret.');
      }
    }

    const dpopProof = await this.verifyTokenEndpointDpopProof(request, dpop);
    this.validatePkceVerifier(body.code_verifier);
    const codeVerifier = body.code_verifier;

    const codeRef = this.authorizationCodes().doc(this.hash(body.code));
    const now = Date.now();
    const codeDoc = await this.firebaseAdmin.db().runTransaction(async transaction => {
      const snapshot = await transaction.get(codeRef);
      if (!snapshot.exists) {
        this.logCodeExchangeFailure('invalid_code', body, request);
        throw new UnauthorizedException('Invalid authorization code.');
      }

      const data = snapshot.data() as OAuthCodeDocument;
      if (data.usedAt) {
        this.logCodeExchangeFailure('reused_code', body, request, data);
        throw new UnauthorizedException('Authorization code has already been used.');
      }

      if (data.expiresAt <= now) {
        this.logCodeExchangeFailure('expired_code', body, request, data);
        throw new UnauthorizedException('Authorization code has expired.');
      }

      if (data.clientId !== client.id || data.redirectUri !== body.redirect_uri) {
        this.logCodeExchangeFailure('client_or_redirect_mismatch', body, request, data);
        throw new UnauthorizedException('Authorization code does not match this client.');
      }

      try {
        this.verifyPkce(data.codeChallenge, codeVerifier);
      } catch {
        this.logCodeExchangeFailure('pkce_mismatch', body, request, data);
        throw new UnauthorizedException('Invalid PKCE verifier.');
      }

      transaction.update(codeRef, {
        usedAt: now,
        updatedAt: FieldValue.serverTimestamp(),
      });
      return data;
    });

    const roles = await this.getUserRoles(codeDoc.email, codeDoc.appId, codeDoc.authTime);
    const issuedAtSeconds = Math.floor(Date.now() / 1000);
    const commonTokenClaims = {
      cnf: dpopProof ? { jkt: dpopProof.jkt } : undefined,
      gty: 'authorization_code' as const,
    };
    const accessToken = this.signJwt({
      ...commonTokenClaims,
      auth_time: codeDoc.authTime,
      app: codeDoc.appId,
      aud: this.issuer,
      client_id: client.id,
      email: codeDoc.email,
      exp: issuedAtSeconds + this.tokenTtlSeconds,
      iat: issuedAtSeconds,
      iss: this.issuer,
      jti: this.randomToken(16),
      nbf: issuedAtSeconds,
      name: codeDoc.name,
      roles,
      scope: codeDoc.scopes.join(' '),
      sub: codeDoc.uid,
      typ: 'access_token',
    });
    const idToken = this.signJwt({
      auth_time: codeDoc.authTime,
      aud: client.id,
      email: codeDoc.email,
      exp: issuedAtSeconds + this.tokenTtlSeconds,
      iat: issuedAtSeconds,
      iss: this.issuer,
      jti: this.randomToken(16),
      nbf: issuedAtSeconds,
      name: codeDoc.name,
      nonce: codeDoc.nonce || undefined,
      roles,
      sub: codeDoc.uid,
      typ: 'id_token',
    });
    const refreshToken = this.issueRefreshTokens ||
      this.persistentMobileClientIds.has(client.id)
      ? await this.issueRefreshToken({
        authTime: codeDoc.authTime,
        appId: codeDoc.appId,
        clientId: client.id,
        dpopJkt: dpopProof?.jkt || null,
        email: codeDoc.email,
        name: codeDoc.name,
        roles,
        scopes: codeDoc.scopes,
        uid: codeDoc.uid,
      })
      : null;
    this.logger.log(
      JSON.stringify({
        event: 'oauth_token_issued',
        clientId: client.id,
        appId: codeDoc.appId,
        uidHash: hashForAudit(codeDoc.uid),
        emailHash: hashForAudit(codeDoc.email),
        scopes: codeDoc.scopes,
        ...auditRequestContext(request),
      }),
    );

    return {
      access_token: accessToken,
      id_token: idToken,
      token_type: dpopProof ? 'DPoP' : 'Bearer',
      expires_in: this.tokenTtlSeconds,
      ...(refreshToken ? { refresh_token: refreshToken } : {}),
      scope: codeDoc.scopes.join(' '),
    };
  }

  async userinfo(authorization?: string, request?: Request, dpop?: string) {
    const token = authorization?.startsWith('Bearer ')
      ? authorization.slice('Bearer '.length)
      : authorization?.startsWith('DPoP ')
        ? authorization.slice('DPoP '.length)
        : '';

    if (!token) {
      throw new UnauthorizedException('Missing access token.');
    }

    const claims = await this.verifyAccessToken(token, request, dpop);
    if (claims.typ !== 'access_token') {
      throw new UnauthorizedException('Access token required.');
    }

    const profile = claims.email && claims.scope?.split(' ').includes('profile')
      ? await readAuthUserProfile(this.firebaseAdmin, claims.email.trim().toLowerCase(), request)
      : {};
    const gender = sharedGender(profile.gender);
    const name = typeof profile.fullname === 'string' ? profile.fullname : claims.name;
    const picture = typeof profile.profilePicture === 'string' && profile.profilePicture
      ? profile.profilePicture : typeof profile.avatarUrl === 'string' ? profile.avatarUrl : undefined;

    return {
      sub: claims.sub,
      email: claims.email,
      name,
      ...(picture ? { picture } : {}),
      ...(gender ? { gender } : {}),
      roles: claims.roles || [],
      app: claims.app,
      scope: claims.scope,
    };
  }

  async verifyAccessToken(
    token: string,
    request?: Request,
    dpop?: string,
  ): Promise<OAuthAccessTokenClaims> {
    const claims = this.verifyJwt(token, {
      audience: this.issuer,
      typ: 'access_token',
    });
    if (claims.typ !== 'access_token') {
      throw new UnauthorizedException('Access token required.');
    }

    await this.securityEvents.assertTokenNotRevoked(claims);

    await this.enforceDpopBinding({
      accessToken: token,
      claims,
      dpop,
      request,
    });
    return claims as OAuthAccessTokenClaims;
  }

  async verifyInternalToken(token: string, audience: string) {
    const claims = this.verifyJwt(token, {
      audience,
      typ: 'internal_access_token',
    });

    if (claims.typ !== 'internal_access_token') {
      throw new UnauthorizedException('Internal access token required.');
    }

    await this.securityEvents.assertTokenNotRevoked(claims);
    return claims as OAuthAccessTokenClaims;
  }

  private async exchangeRefreshToken(
    body: TokenPayload,
    request: Request,
    dpop?: string,
  ) {
    if (!body.client_id || !body.refresh_token) {
      throw new BadRequestException('client_id and refresh_token are required.');
    }

    const client = await this.appsService.resolveOauthClient(body.client_id);
    if (!client) {
      throw new BadRequestException('Unknown OAuth client.');
    }

    if (await this.appsService.isConfidentialClient(body.client_id)) {
      if (!body.client_secret || !(await this.appsService.verifyClientSecret(body.client_id, body.client_secret))) {
        throw new UnauthorizedException('A valid client secret is required.');
      }
    }
    const refreshTokenHash = this.hash(body.refresh_token);
    const now = Date.now();
    const refreshRef = this.refreshTokens().doc(refreshTokenHash);
    const nextRawToken = this.randomToken(48);
    const nextHash = this.hash(nextRawToken);
    const preflightSnapshot = await refreshRef.get();
    const preflightRecord = preflightSnapshot.exists
      ? (preflightSnapshot.data() as RefreshTokenDocument)
      : null;
    if (
      !this.issueRefreshTokens &&
      !this.persistentMobileClientIds.has(preflightRecord?.clientId || '')
    ) {
      throw new BadRequestException('Refresh tokens are not enabled.');
    }

    if (preflightRecord?.dpopJkt) {
      const proof = await this.verifyDpopProof({
        accessToken: body.refresh_token,
        dpop,
        expectedHtm: 'POST',
        expectedHtu: `${this.issuer}/oauth/token`,
      });

      if (proof.jkt !== preflightRecord.dpopJkt) {
        throw new UnauthorizedException('DPoP key mismatch.');
      }
    } else if (this.dpopRequired) {
      throw new UnauthorizedException('DPoP proof required.');
    }

    const outcome = await this.firebaseAdmin.db().runTransaction(async transaction => {
      const snapshot = await transaction.get(refreshRef);

      if (!snapshot.exists) {
        throw new UnauthorizedException('Invalid refresh token.');
      }

      const current = snapshot.data() as RefreshTokenDocument;
      if (current.clientId !== client.id) {
        throw new UnauthorizedException('Refresh token client mismatch.');
      }

      if (current.usedAt) {
        await this.revokeRefreshTokenFamily(
          transaction,
          current.familyId,
          'reuse_detected',
          now,
        );
        // Throwing here would roll back the queued family revocations. Return
        // an outcome so Firestore commits before the request is rejected.
        return { replay: true as const, record: current };
      }

      if (current.revokedAt || current.expiresAt <= now) {
        throw new UnauthorizedException('Refresh token is no longer valid.');
      }
      const absoluteExpiresAt =
        this.persistentMobileClientIds.has(current.clientId)
          ? current.absoluteExpiresAt ?? now + this.mobileRefreshTokenTtlMs
          : current.absoluteExpiresAt;
      transaction.update(refreshRef, {
        usedAt: now,
        updatedAt: FieldValue.serverTimestamp(),
      });
      transaction.set(this.refreshTokens().doc(nextHash), {
        ...current,
        createdAt: FieldValue.serverTimestamp(),
        ...(absoluteExpiresAt ? { absoluteExpiresAt } : {}),
        expiresAt: absoluteExpiresAt ?? now + this.refreshTokenTtlMs,
        generation: current.generation + 1,
        parentTokenHash: refreshTokenHash,
        revokedAt: null,
        revokedReason: null,
        tokenHash: nextHash,
        updatedAt: FieldValue.serverTimestamp(),
        usedAt: null,
      });

      return { replay: false as const, record: current };
    });

    const { record } = outcome;
    if (outcome.replay) {
      this.logger.warn(JSON.stringify({
        event: 'oauth_refresh_token_reuse_detected',
        clientId: client.id,
        familyIdHash: hashForAudit(record.familyId),
        uidHash: hashForAudit(record.uid),
        emailHash: hashForAudit(record.email),
        ...auditRequestContext(request),
      }));
      throw new UnauthorizedException('Refresh token reuse detected.');
    }

    const issuedAtSeconds = Math.floor(Date.now() / 1000);
    const accessToken = this.signJwt({
      app: record.appId,
      auth_time: record.authTime ?? 0,
      aud: this.issuer,
      client_id: client.id,
      cnf: record.dpopJkt ? { jkt: record.dpopJkt } : undefined,
      email: record.email,
      exp: issuedAtSeconds + this.tokenTtlSeconds,
      gty: 'refresh_token',
      iat: issuedAtSeconds,
      iss: this.issuer,
      jti: this.randomToken(16),
      nbf: issuedAtSeconds,
      name: record.name,
      roles: record.roles,
      scope: record.scopes.join(' '),
      sub: record.uid,
      typ: 'access_token',
    });

    return {
      access_token: accessToken,
      expires_in: this.tokenTtlSeconds,
      refresh_token: nextRawToken,
      scope: record.scopes.join(' '),
      token_type: record.dpopJkt ? 'DPoP' : 'Bearer',
    };
  }

  private async exchangeSubjectToken(
    body: TokenPayload,
    request: Request,
    dpop?: string,
  ) {
    if (!body.client_id || !this.isTokenExchangeClient(body.client_id)) {
      throw new UnauthorizedException('Token exchange client is not allowed.');
    }

    if (
      !body.subject_token ||
      body.subject_token_type !== 'urn:ietf:params:oauth:token-type:access_token'
    ) {
      throw new BadRequestException('A subject access token is required.');
    }

    const audience = this.assertInternalAudience(body.audience);
    const subjectClaims = await this.verifyAccessToken(
      body.subject_token,
      request,
      dpop,
    );
    const scopes = this.resolveRequestedScopeSubset(
      body.scope,
      (subjectClaims.scope || '').split(/\s+/).filter(Boolean),
    );
    const issuedAtSeconds = Math.floor(Date.now() / 1000);

    return {
      access_token: this.signJwt({
        act: { client_id: body.client_id, sub: body.client_id },
        aud: audience,
        client_id: body.client_id,
        email: subjectClaims.email,
        auth_time: subjectClaims.auth_time ?? subjectClaims.iat,
        app: subjectClaims.app,
        exp: issuedAtSeconds + this.internalTokenTtlSeconds,
        gty: 'token_exchange',
        iat: issuedAtSeconds,
        iss: this.issuer,
        jti: this.randomToken(16),
        nbf: issuedAtSeconds,
        name: subjectClaims.name,
        roles: subjectClaims.roles || [],
        scope: scopes.join(' '),
        sub: subjectClaims.sub,
        typ: 'internal_access_token',
      }),
      expires_in: this.internalTokenTtlSeconds,
      issued_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      scope: scopes.join(' '),
      token_type: 'Bearer',
    };
  }

  private async exchangeClientCredentials(body: TokenPayload, request: Request) {
    if (!body.client_id) {
      throw new BadRequestException('client_id is required.');
    }

    const client = this.m2mClients.get(body.client_id);
    if (!client) {
      throw new UnauthorizedException('Unknown M2M client.');
    }

    await this.enforceM2mRateLimit(client, request);
    await this.verifyClientAssertion(body, client);

    const audience = this.assertM2mAudience(body.audience, client);
    const scopes = this.resolveRequestedScopeSubset(
      body.scope,
      client.allowedScopes,
    );
    const issuedAtSeconds = Math.floor(Date.now() / 1000);

    return {
      access_token: this.signJwt({
        aud: audience,
        client_id: client.id,
        exp: issuedAtSeconds + this.tokenTtlSeconds,
        gty: 'client_credentials',
        iat: issuedAtSeconds,
        iss: this.issuer,
        jti: this.randomToken(16),
        nbf: issuedAtSeconds,
        roles: [],
        scope: scopes.join(' '),
        sub: client.id,
        typ: 'access_token',
      }),
      expires_in: this.tokenTtlSeconds,
      scope: scopes.join(' '),
      token_type: 'Bearer',
    };
  }

  private async validateAuthorizeParams(params: AuthorizeParams) {
    assertOAuthInput(params);
    if (params.prompt && !['none', 'login', 'select_account'].includes(params.prompt)) {
      throw new BadRequestException('Unsupported prompt.');
    }
    if (params.response_type !== 'code') {
      throw new BadRequestException('response_type must be code.');
    }

    const client = await this.appsService.resolveOauthClient(params.client_id);
    if (!client) {
      throw new BadRequestException('Unknown OAuth client.');
    }

    if (!params.redirect_uri || !this.isRegisteredRedirectUri(params.redirect_uri, client)) {
      throw new BadRequestException('Invalid redirect_uri for this client.');
    }

    if (params.response_mode && params.response_mode !== 'jwt' && params.response_mode !== 'query') {
      return this.redirectError(params, 'invalid_request', 'Unsupported response_mode.', client);
    }

    if (this.jarmRequired && params.response_mode !== 'jwt') {
      return this.redirectError(params, 'invalid_request', 'response_mode=jwt is required.', client);
    }

    if (!this.isOauthOpaqueParam(params.state, 16, 512)) {
      return this.redirectError(params, 'invalid_request', 'state is required.', client);
    }

    if (!this.isOauthOpaqueParam(params.nonce, 16, 512)) {
      return this.redirectError(params, 'invalid_request', 'nonce is required.', client);
    }

    if (
      params.code_challenge_method !== 'S256' ||
      !this.isPkceCodeChallenge(params.code_challenge)
    ) {
      return this.redirectError(params, 'invalid_request', 'PKCE S256 is required.', client);
    }

    if (!this.resolveScopes(params.scope, client).includes('openid')) {
      return this.redirectError(params, 'invalid_scope', 'openid scope is required.', client);
    }

    return client;
  }

  private redirectError(
    params: AuthorizeParams,
    error: string,
    description: string,
    client?: ChefuOauthClient,
  ): never {
    if (!params.redirect_uri) {
      throw new BadRequestException(description);
    }

    const url = new URL(params.redirect_uri);
    if (client && this.shouldUseJarm(params)) {
      const now = Math.floor(Date.now() / 1000);
      url.searchParams.set(
        'response',
        this.signJwtPayload({
          aud: client.id,
          client_id: client.id,
          error,
          error_description: description,
          exp: now + this.jarmTtlSeconds,
          iat: now,
          iss: this.issuer,
          jti: this.randomToken(16),
          nbf: now,
          state: params.state,
        }),
      );
    } else {
      url.searchParams.set('error', error);
      url.searchParams.set('error_description', description);
      if (params.state) url.searchParams.set('state', params.state);
    }

    throw new BadRequestException({
      error,
      error_description: description,
      redirect_to: url.toString(),
    });
  }

  private async getSessionUser(request: Request) {
    const sessionCookie = request.cookies?.[SESSION_COOKIE_NAME];
    if (!sessionCookie) return null;

    try {
      const decoded = await this.firebaseAdmin.auth().verifySessionCookie(sessionCookie, true);
      return decoded.uid && decoded.email && decoded.email_verified === true ? decoded : null;
    } catch {
      return null;
    }
  }

  private buildLoginRedirect(params: AuthorizeParams, client: ChefuOauthClient) {
    const loginUrl = new URL('/login', this.accountUrl);
    loginUrl.searchParams.set('app', client.appId);
    if (params.prompt === 'login' || params.prompt === 'select_account') loginUrl.searchParams.set('prompt', params.prompt);
    loginUrl.searchParams.set('returnTo', `${this.issuer}/oauth/authorize?${new URLSearchParams({
      ...(params.client_id ? { client_id: params.client_id } : {}),
      ...(params.code_challenge ? { code_challenge: params.code_challenge } : {}),
      ...(params.code_challenge_method
        ? { code_challenge_method: params.code_challenge_method }
        : {}),
      ...(params.nonce ? { nonce: params.nonce } : {}),
      ...(params.redirect_uri ? { redirect_uri: params.redirect_uri } : {}),
      ...(params.response_mode ? { response_mode: params.response_mode } : {}),
      ...(params.response_type ? { response_type: params.response_type } : {}),
      ...(params.scope ? { scope: params.scope } : {}),
      ...(params.state ? { state: params.state } : {}),
    }).toString()}`);
    return loginUrl.toString();
  }

  private resolveScopes(scope: string | undefined, client: ChefuOauthClient) {
    const requested = (scope || 'openid profile email')
      .split(/\s+/)
      .map(item => item.trim())
      .filter(Boolean);
    const allowed = new Set(client.scopes);

    return [...new Set(requested)].filter(item => allowed.has(item));
  }

  private supportedScopes() {
    return [
      ...new Set([
        ...this.appsService.oauthClients().flatMap(client => client.scopes),
        ...Array.from(this.m2mClients.values()).flatMap(client => client.allowedScopes),
      ]),
    ];
  }

  private activeSigningKey() {
    const active = this.signingKeys.find(key => key.status === 'active');
    if (!active) {
      throw new Error('No active OAuth signing key is configured.');
    }

    return active;
  }

  private loadSigningKeys(): SigningKey[] {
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

  private parseSigningKeysJson(): SigningKey[] {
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

  private parseM2mClients() {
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

  private normalizePrivateKey(raw?: string) {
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

  private async verifyTokenEndpointDpopProof(request: Request, dpop?: string) {
    if (!dpop) {
      if (this.dpopRequired) {
        throw new UnauthorizedException('DPoP proof required.');
      }

      return null;
    }

    return this.verifyDpopProof({
      dpop,
      expectedHtm: request.method,
      expectedHtu: `${this.issuer}/oauth/token`,
    });
  }

  private async enforceDpopBinding({
    accessToken,
    claims,
    dpop,
    request,
  }: {
    accessToken: string;
    claims: TokenClaims;
    dpop?: string;
    request?: Request;
  }) {
    if (!claims.cnf?.jkt) {
      if (this.dpopRequired) {
        throw new UnauthorizedException('DPoP-bound access token required.');
      }

      return;
    }

    if (!request) {
      throw new UnauthorizedException('DPoP proof cannot be verified.');
    }

    const proof = await this.verifyDpopProof({
      accessToken,
      dpop,
      expectedHtm: request.method,
      expectedHtu: this.absoluteRequestUrl(request),
    });

    if (proof.jkt !== claims.cnf.jkt) {
      throw new UnauthorizedException('DPoP key mismatch.');
    }
  }

  private async verifyDpopProof({
    accessToken,
    dpop,
    expectedHtm,
    expectedHtu,
  }: {
    accessToken?: string;
    dpop?: string;
    expectedHtm: string;
    expectedHtu: string;
  }): Promise<DpopVerificationResult> {
    if (!dpop) {
      throw new UnauthorizedException('DPoP proof required.');
    }

    const { header, payload, signingInput, signature } = this.parseJwt(dpop);
    if (
      header.typ !== 'dpop+jwt' ||
      (header.alg !== 'ES256' && header.alg !== 'RS256') ||
      !this.isPublicJwk(header.jwk)
    ) {
      throw new UnauthorizedException('Invalid DPoP header.');
    }

    if (!this.verifyJwkSignature(header.jwk, header.alg, signingInput, signature)) {
      throw new UnauthorizedException('Invalid DPoP signature.');
    }

    const proof = payload as DpopProof;
    const now = Math.floor(Date.now() / 1000);
    if (
      proof.htm !== expectedHtm.toUpperCase() ||
      proof.htu !== expectedHtu ||
      typeof proof.jti !== 'string' ||
      !proof.jti || proof.jti.length > 256 ||
      typeof proof.iat !== 'number' ||
      !Number.isInteger(proof.iat) ||
      proof.iat < now - 300 ||
      proof.iat > now + this.clockSkewSeconds
    ) {
      throw new UnauthorizedException('Invalid DPoP proof claims.');
    }

    if (accessToken) {
      const expectedAth = this.base64Url(
        createHash('sha256').update(accessToken).digest(),
      );
      if (proof.ath !== expectedAth) {
        throw new UnauthorizedException('Invalid DPoP access token hash.');
      }
    }

    const jkt = this.jwkThumbprint(header.jwk);
    // Retain replay protection for the entire accepted proof lifetime, including
    // future iat within clock skew. Operation count remains one reservation.
    await this.enforceReplayCache(`dpop:${jkt}:${proof.jti}`, Math.max(1, proof.iat + 301 - now));

    return {
      jkt,
      jti: proof.jti,
    };
  }

  private async issueRefreshToken({
    appId,
    authTime,
    clientId,
    dpopJkt,
    email,
    name,
    roles,
    scopes,
    uid,
  }: {
    appId: string;
    authTime?: number;
    clientId: string;
    dpopJkt?: string | null;
    email: string;
    name?: string;
    roles: string[];
    scopes: string[];
    uid: string;
  }) {
    const rawToken = this.randomToken(48);
    const tokenHash = this.hash(rawToken);
    const now = Date.now();
    const absoluteExpiresAt =
      this.persistentMobileClientIds.has(clientId)
        ? now + this.mobileRefreshTokenTtlMs
        : undefined;

    await this.refreshTokens().doc(tokenHash).set({
      appId,
      ...(authTime ? { authTime } : {}),
      clientId,
      createdAt: FieldValue.serverTimestamp(),
      dpopJkt: dpopJkt || null,
      email,
      expiresAt: absoluteExpiresAt ?? now + this.refreshTokenTtlMs,
      ...(absoluteExpiresAt ? { absoluteExpiresAt } : {}),
      familyId: this.randomToken(16),
      generation: 0,
      name,
      parentTokenHash: null,
      revokedAt: null,
      revokedReason: null,
      roles,
      scopes,
      tokenHash,
      uid,
      updatedAt: FieldValue.serverTimestamp(),
      usedAt: null,
    });

    return rawToken;
  }

  private async revokeRefreshTokenFamily(
    transaction: Transaction,
    familyId: string,
    reason: string,
    now: number,
  ) {
    const snapshot = await transaction.get(
      this.refreshTokens().where('familyId', '==', familyId).where('usedAt', '==', null).where('revokedAt', '==', null),
    );

    snapshot.docs.forEach(doc => {
      transaction.update(doc.ref, {
        revokedAt: now,
        revokedReason: reason,
        updatedAt: FieldValue.serverTimestamp(),
      });
    });
  }

  private async verifyClientAssertion(body: TokenPayload, client: M2mClient) {
    if (
      body.client_assertion_type !==
      'urn:ietf:params:oauth:client-assertion-type:jwt-bearer' ||
      !body.client_assertion
    ) {
      throw new UnauthorizedException('private_key_jwt client assertion required.');
    }

    const { header, payload, signingInput, signature } = this.parseJwt(
      body.client_assertion,
    );
    const key =
      typeof header.kid === 'string'
        ? client.jwks.keys.find(candidate => candidate.kid === header.kid)
        : null;

    if (
      header.typ !== 'JWT' ||
      (header.alg !== 'ES256' && header.alg !== 'RS256') ||
      !key ||
      !this.isPublicJwk(key) ||
      !this.verifyJwkSignature(key, header.alg, signingInput, signature)
    ) {
      throw new UnauthorizedException('Invalid client assertion signature.');
    }

    const now = Math.floor(Date.now() / 1000);
    const claims = payload as {
      aud?: unknown;
      exp?: unknown;
      iat?: unknown;
      iss?: unknown;
      jti?: unknown;
      sub?: unknown;
    };

    if (
      claims.iss !== client.id ||
      claims.sub !== client.id ||
      claims.aud !== `${this.issuer}/oauth/token` ||
      typeof claims.jti !== 'string' ||
      !claims.jti || claims.jti.length > 256 ||
      typeof claims.iat !== 'number' ||
      typeof claims.exp !== 'number' ||
      !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp) ||
      claims.iat <= 0 || claims.exp <= claims.iat ||
      claims.iat > now + this.clockSkewSeconds ||
      claims.exp <= now ||
      claims.exp - claims.iat > 300
    ) {
      throw new UnauthorizedException('Invalid client assertion claims.');
    }

    await this.enforceReplayCache(
      `client_assertion:${client.id}:${claims.jti}`,
      Math.max(1, claims.exp - now),
    );
  }

  private async enforceM2mRateLimit(client: M2mClient, request: Request) {
    const result = await this.runtimeLimits.reserve({
      collection: 'runtime_oauth_m2m_limits',
      key: `${client.id}:${request.path}`,
      limit: client.rateLimitPerMinute,
      windowMs: 60_000,
    });

    if (result.limited) {
      this.logger.warn(
        JSON.stringify({
          event: 'oauth_m2m_rate_limit_denied',
          clientId: client.id,
          ...auditRequestContext(request),
        }),
      );
      throw new UnauthorizedException('Client rate limit exceeded.');
    }
  }

  private assertM2mAudience(audience: string | undefined, client: M2mClient) {
    const resolved = audience || client.allowedAudiences[0] || this.issuer;

    if (!client.allowedAudiences.includes(resolved)) {
      throw new BadRequestException('Audience is not allowed for this client.');
    }

    return resolved;
  }

  private assertInternalAudience(audience?: string) {
    if (!audience) {
      throw new BadRequestException('audience is required.');
    }

    const allowed = (process.env.OAUTH_INTERNAL_AUDIENCES || [
      'admin-service',
      'quantum-service',
    ].join(','))
      .split(',')
      .map(item => item.trim())
      .filter(Boolean);

    if (!allowed.includes(audience)) {
      throw new BadRequestException('Internal audience is not allowed.');
    }

    return audience;
  }

  private isTokenExchangeClient(clientId: string) {
    const allowed = (process.env.OAUTH_TOKEN_EXCHANGE_CLIENT_IDS || 'chefu-api-gateway')
      .split(',')
      .map(item => item.trim())
      .filter(Boolean);

    return allowed.includes(clientId);
  }

  private resolveRequestedScopeSubset(
    requestedScope: string | undefined,
    allowedScopes: string[],
  ) {
    const allowed = new Set(allowedScopes);
    const requested = (requestedScope || allowedScopes.join(' '))
      .split(/\s+/)
      .map(scope => scope.trim())
      .filter(Boolean);

    for (const scope of requested) {
      if (!allowed.has(scope)) {
        throw new BadRequestException(`Scope "${scope}" is not allowed.`);
      }
    }

    return [...new Set(requested)];
  }

  private parseJwt(token: string) {
    return parseOAuthJwt(token);
  }

  private isPublicJwk(value: unknown): value is NodeJsonWebKey {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;

    const jwk = value as NodeJsonWebKey & Record<string, unknown>;
    if (
      'd' in jwk ||
      'p' in jwk ||
      'q' in jwk ||
      'dp' in jwk ||
      'dq' in jwk ||
      'qi' in jwk || 'oth' in jwk
    ) {
      return false;
    }

    return (
      (jwk.kty === 'RSA' &&
        typeof jwk.n === 'string' && /^[A-Za-z0-9_-]{342,1366}$/.test(jwk.n) &&
        typeof jwk.e === 'string' && /^[A-Za-z0-9_-]{2,8}$/.test(jwk.e)) ||
      (jwk.kty === 'EC' &&
        jwk.crv === 'P-256' &&
        typeof jwk.x === 'string' && /^[A-Za-z0-9_-]{43}$/.test(jwk.x) &&
        typeof jwk.y === 'string' && /^[A-Za-z0-9_-]{43}$/.test(jwk.y))
    );
  }

  private verifyJwkSignature(
    jwk: NodeJsonWebKey,
    alg: unknown,
    signingInput: string,
    signature: Buffer,
  ) {
    if (!this.isPublicJwk(jwk) || !((alg === 'RS256' && jwk.kty === 'RSA') || (alg === 'ES256' && jwk.kty === 'EC'))) return false;
    let publicKey: KeyObject;
    try {
      publicKey = createPublicKey({ key: jwk as import('node:crypto').JsonWebKey, format: 'jwk' });
      if (jwk.kty === 'RSA' && (publicKey.asymmetricKeyDetails?.modulusLength || 0) < 2048) return false;
    } catch { return false; }
    const verifier = createVerify(alg === 'RS256' ? 'RSA-SHA256' : 'SHA256');
    verifier.update(signingInput);
    verifier.end();

    if (alg === 'ES256') {
      return verifier.verify(
        { key: publicKey, dsaEncoding: 'ieee-p1363' },
        signature,
      );
    }

    return verifier.verify(publicKey, signature);
  }

  private jwkThumbprint(jwk: NodeJsonWebKey) {
    if (jwk.kty === 'RSA') {
      return this.base64Url(
        createHash('sha256')
          .update(JSON.stringify({ e: jwk.e, kty: jwk.kty, n: jwk.n }))
          .digest(),
      );
    }

    if (jwk.kty === 'EC') {
      return this.base64Url(
        createHash('sha256')
          .update(
            JSON.stringify({
              crv: jwk.crv,
              kty: jwk.kty,
              x: jwk.x,
              y: jwk.y,
            }),
          )
          .digest(),
      );
    }

    throw new UnauthorizedException('Unsupported JWK type.');
  }

  private async enforceReplayCache(key: string, ttlSeconds: number) {
    if (!(await this.runtimeLimits.assertNotReplay(key, ttlSeconds))) {
      throw new UnauthorizedException('Replay detected.');
    }
  }

  private absoluteRequestUrl(request: Request) {
    return `${this.issuer}${request.path}`;
  }

  private isRegisteredRedirectUri(redirectUri: string, client: ChefuOauthClient) {
    if (!client.redirectUris.includes(redirectUri)) return false;

    try {
      const url = new URL(redirectUri);
      return !url.hash && !url.username && !url.password;
    } catch {
      return false;
    }
  }

  private isOauthOpaqueParam(
    value: string | undefined,
    minLength: number,
    maxLength: number,
  ) {
    return (
      typeof value === 'string' &&
      value.length >= minLength &&
      value.length <= maxLength &&
      /^[A-Za-z0-9._~:-]+$/.test(value)
    );
  }

  private isPkceCodeChallenge(value: string | undefined) {
    return (
      typeof value === 'string' &&
      value.length === 43 &&
      /^[A-Za-z0-9_-]+$/.test(value)
    );
  }

  private validatePkceVerifier(codeVerifier: string) {
    if (
      codeVerifier.length < 43 ||
      codeVerifier.length > 128 ||
      !/^[A-Za-z0-9._~-]+$/.test(codeVerifier)
    ) {
      throw new UnauthorizedException('Invalid PKCE verifier.');
    }
  }

  private verifyPkce(codeChallenge: string, codeVerifier: string) {
    this.validatePkceVerifier(codeVerifier);

    const actual = this.base64Url(createHash('sha256').update(codeVerifier).digest());
    const expectedBuffer = Buffer.from(codeChallenge);
    const actualBuffer = Buffer.from(actual);

    if (
      expectedBuffer.length !== actualBuffer.length ||
      !timingSafeEqual(expectedBuffer, actualBuffer)
    ) {
      throw new UnauthorizedException('Invalid PKCE verifier.');
    }
  }

  private signJwt(claims: TokenClaims) {
    return this.signJwtPayload(claims);
  }

  private signJwtPayload(claims: Record<string, unknown>) {
    const signingKey = this.activeSigningKey();
    const header = this.base64UrlJson({
      alg: 'RS256',
      kid: signingKey.kid,
      typ: 'JWT',
    });
    const payload = this.base64UrlJson(claims);
    const signingInput = `${header}.${payload}`;
    const signer = createSign('RSA-SHA256');
    signer.update(signingInput);
    signer.end();
    const signature = signer.sign(signingKey.privateKey);

    return `${signingInput}.${this.base64Url(signature)}`;
  }

  private verifyJwt(token: string, policy: JwtValidationPolicy) {
    const { header, payload, signingInput, signature } = this.parseJwt(token);
    if (
      header.typ !== 'JWT' ||
      header.alg !== 'RS256' ||
      typeof header.kid !== 'string'
    ) {
      throw new UnauthorizedException('Unsupported token signing key.');
    }

    const signingKey = this.signingKeys.find(key => key.kid === header.kid);
    if (!signingKey) {
      throw new UnauthorizedException('Unsupported token signing key.');
    }

    const verifier = createVerify('RSA-SHA256');
    verifier.update(signingInput);
    verifier.end();

    if (!verifier.verify(signingKey.publicKey, signature)) {
      throw new UnauthorizedException('Invalid access token signature.');
    }

    const claims = payload as Partial<TokenClaims>;
    this.validateJwtClaims(claims, policy);

    return claims;
  }

  private validateJwtClaims(
    claims: Partial<TokenClaims>,
    policy: JwtValidationPolicy,
  ): asserts claims is TokenClaims {
    const now = Math.floor(Date.now() / 1000);
    const { exp, iat, nbf } = claims;

    if (
      claims.iss !== this.issuer ||
      claims.aud !== policy.audience ||
      claims.typ !== policy.typ ||
      typeof claims.sub !== 'string' ||
      !claims.sub || claims.sub.length > 256 ||
      typeof claims.jti !== 'string' ||
      !claims.jti || claims.jti.length > 256 ||
      typeof iat !== 'number' ||
      typeof nbf !== 'number' ||
      typeof exp !== 'number' ||
      !Number.isInteger(iat) ||
      !Number.isInteger(nbf) ||
      !Number.isInteger(exp)
    ) {
      throw new UnauthorizedException('Access token claims are invalid.');
    }

    if (iat > now + this.clockSkewSeconds) {
      throw new UnauthorizedException('Access token was issued in the future.');
    }
    if (claims.auth_time !== undefined && (!Number.isSafeInteger(claims.auth_time) ||
        claims.auth_time < 0 || claims.auth_time > iat + this.clockSkewSeconds)) {
      throw new UnauthorizedException('Access token authentication time is invalid.');
    }

    if (nbf > now + this.clockSkewSeconds) {
      throw new UnauthorizedException('Access token is not active yet.');
    }

    if (exp <= now - this.clockSkewSeconds) {
      throw new UnauthorizedException('Access token has expired.');
    }

    if (iat <= 0 || exp <= iat || nbf > exp || exp - iat > this.tokenTtlSeconds + this.clockSkewSeconds) {
      throw new UnauthorizedException('Access token lifetime is invalid.');
    }

    if (
      claims.roles !== undefined &&
      (!Array.isArray(claims.roles) ||
        claims.roles.length > 100 || !claims.roles.every(role => typeof role === 'string' && role.length <= 128))
    ) {
      throw new UnauthorizedException('Access token roles claim is invalid.');
    }
  }

  private async getUserRoles(email: string, appId?: string, authTime?: number) {
    if (!email) return [];

    const snapshot = await this.firebaseAdmin
      .db()
      .collection('users')
      .doc(email)
      .get();
    const profile = snapshot.data();
    if (appId && profile?.apps?.[appId]?.enabled === false) throw new ForbiddenException('Application access is suspended.');
    const revokedAfter = Math.max(Number(profile?.oauthRevokedAfter || 0), Number(appId ? profile?.apps?.[appId]?.oauthRevokedAfter || 0 : 0));
    if (revokedAfter && (!authTime || authTime <= revokedAfter)) throw new UnauthorizedException('Sign in again to continue.');
    const roles = profile?.roles;
    return Array.isArray(roles) ? roles.map(String) : [];
  }

  private parseJwtSegment(segment: string) {
    try {
      return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as unknown;
    } catch {
      throw new UnauthorizedException('Malformed access token.');
    }
  }

  private authorizationCodes() {
    return this.firebaseAdmin.db().collection('oauth_authorization_codes');
  }

  private refreshTokens() {
    return this.firebaseAdmin.db().collection('oauth_refresh_tokens');
  }

  private logCodeExchangeFailure(
    reason: string,
    body: Pick<TokenPayload, 'client_id' | 'code' | 'redirect_uri'>,
    request?: Request,
    codeDoc?: Partial<OAuthCodeDocument>,
  ) {
    this.logger.warn(
      JSON.stringify({
        event: 'oauth_code_exchange_failed',
        reason,
        clientId: body.client_id || null,
        appId: codeDoc?.appId || null,
        codeHash: hashForAudit(body.code),
        redirectUriHash: hashForAudit(body.redirect_uri),
        expectedClientId: codeDoc?.clientId || null,
        expectedRedirectUriHash: hashForAudit(codeDoc?.redirectUri),
        uidHash: hashForAudit(codeDoc?.uid),
        emailHash: hashForAudit(codeDoc?.email),
        ...auditRequestContext(request),
      }),
    );
  }

  private randomToken(bytes: number) {
    return this.base64Url(randomBytes(bytes));
  }

  private hash(value: string) {
    return createHash('sha256').update(value).digest('hex');
  }

  private base64UrlJson(value: unknown) {
    return this.base64Url(Buffer.from(JSON.stringify(value)));
  }

  private base64Url(value: Buffer) {
    return value.toString('base64url');
  }

  private cleanUrl(value: string) {
    return value.replace(/\/$/, '');
  }

  private safeNumber(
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
