import { UnauthorizedException } from '@nestjs/common';
import { createHash, createPublicKey, createSign, createVerify, timingSafeEqual, KeyObject } from 'node:crypto';
import { parseOAuthJwt } from './oauth-input';
import { OAuthConfigBase } from './oauth-config.base';
import type { TokenClaims, JwtValidationPolicy, NodeJsonWebKey } from './oauth.types';

export class OAuthJwtBase extends OAuthConfigBase {
  protected parseJwt(token: string) {
    return parseOAuthJwt(token);
  }

  protected isPublicJwk(value: unknown): value is NodeJsonWebKey {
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

  protected verifyJwkSignature(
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

  protected jwkThumbprint(jwk: NodeJsonWebKey) {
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

  protected isOauthOpaqueParam(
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

  protected isPkceCodeChallenge(value: string | undefined) {
    return (
      typeof value === 'string' &&
      value.length === 43 &&
      /^[A-Za-z0-9_-]+$/.test(value)
    );
  }

  protected validatePkceVerifier(codeVerifier: string) {
    if (
      codeVerifier.length < 43 ||
      codeVerifier.length > 128 ||
      !/^[A-Za-z0-9._~-]+$/.test(codeVerifier)
    ) {
      throw new UnauthorizedException('Invalid PKCE verifier.');
    }
  }

  protected verifyPkce(codeChallenge: string, codeVerifier: string) {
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

  protected signJwt(claims: TokenClaims) {
    return this.signJwtPayload(claims);
  }

  protected signJwtPayload(claims: Record<string, unknown>) {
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

  protected verifyJwt(token: string, policy: JwtValidationPolicy) {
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

  protected validateJwtClaims(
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

  protected parseJwtSegment(segment: string) {
    try {
      return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as unknown;
    } catch {
      throw new UnauthorizedException('Malformed access token.');
    }
  }
}
