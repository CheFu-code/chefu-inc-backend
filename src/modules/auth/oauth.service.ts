import { BadRequestException, Injectable, UnauthorizedException } from '@nestjs/common';
import { Request } from 'express';
import { sharedGender } from './shared-profile';
import { readAuthUserProfile } from './auth-user-profile';
import { assertOAuthInput } from './oauth-input';
import { OAuthAuthorizationBase } from './oauth-authorization.base';
import type { TokenPayload, NodeJsonWebKey } from './oauth.types';
export type { OAuthAccessTokenClaims } from './oauth.types';

@Injectable()
export class OAuthService extends OAuthAuthorizationBase {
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

  protected async exchangeSubjectToken(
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

  protected async exchangeClientCredentials(body: TokenPayload, request: Request) {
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
}
