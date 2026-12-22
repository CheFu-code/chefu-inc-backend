import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { Request } from 'express';
import { createHash } from 'node:crypto';
import { auditRequestContext } from '../../common/security-audit';
import { OAuthJwtBase } from './oauth-jwt.base';
import type { TokenClaims, OAuthAccessTokenClaims, TokenPayload, DpopProof, DpopVerificationResult, M2mClient } from './oauth.types';

export class OAuthProofBase extends OAuthJwtBase {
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

  protected async verifyTokenEndpointDpopProof(request: Request, dpop?: string) {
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

  protected async enforceDpopBinding({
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

  protected async verifyDpopProof({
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

  protected async verifyClientAssertion(body: TokenPayload, client: M2mClient) {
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

  protected async enforceM2mRateLimit(client: M2mClient, request: Request) {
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

  protected assertM2mAudience(audience: string | undefined, client: M2mClient) {
    const resolved = audience || client.allowedAudiences[0] || this.issuer;

    if (!client.allowedAudiences.includes(resolved)) {
      throw new BadRequestException('Audience is not allowed for this client.');
    }

    return resolved;
  }

  protected assertInternalAudience(audience?: string) {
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

  protected isTokenExchangeClient(clientId: string) {
    const allowed = (process.env.OAUTH_TOKEN_EXCHANGE_CLIENT_IDS || 'chefu-api-gateway')
      .split(',')
      .map(item => item.trim())
      .filter(Boolean);

    return allowed.includes(clientId);
  }

  protected resolveRequestedScopeSubset(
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

  protected async enforceReplayCache(key: string, ttlSeconds: number) {
    if (!(await this.runtimeLimits.assertNotReplay(key, ttlSeconds))) {
      throw new UnauthorizedException('Replay detected.');
    }
  }

  protected absoluteRequestUrl(request: Request) {
    return `${this.issuer}${request.path}`;
  }
}
