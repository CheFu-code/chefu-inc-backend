import { BadRequestException, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { Request } from 'express';
import { FieldValue, Transaction } from 'firebase-admin/firestore';
import { auditRequestContext, hashForAudit } from '../../common/security-audit';
import { OAuthProofBase } from './oauth-proof.base';
import type { OAuthCodeDocument, RefreshTokenDocument, TokenPayload } from './oauth.types';

export class OAuthGrantsBase extends OAuthProofBase {
  protected async exchangeCode(body: TokenPayload, request: Request, dpop?: string) {
    if (body.grant_type !== 'authorization_code') {
      throw new BadRequestException('Only authorization_code grant is supported.');
    }

    if (!body.client_id || !body.code || !body.redirect_uri || !body.code_verifier) {
      throw new BadRequestException(
        'client_id, code, redirect_uri, and code_verifier are required.',
      );
    }

    const client = await this.appsService.resolveOauthClient(body.client_id, request);
    if (!client) {
      throw new BadRequestException('Unknown OAuth client.');
    }

    const appRecord = await this.appsService.getAppRecord(body.client_id, request);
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

  protected async exchangeRefreshToken(
    body: TokenPayload,
    request: Request,
    dpop?: string,
  ) {
    if (!body.client_id || !body.refresh_token) {
      throw new BadRequestException('client_id and refresh_token are required.');
    }

    const client = await this.appsService.resolveOauthClient(body.client_id, request);
    if (!client) {
      throw new BadRequestException('Unknown OAuth client.');
    }

    if (await this.appsService.isConfidentialClient(body.client_id, request)) {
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

  protected async issueRefreshToken({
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

  protected async revokeRefreshTokenFamily(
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

  protected async getUserRoles(email: string, appId?: string, authTime?: number) {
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

  protected authorizationCodes() {
    return this.firebaseAdmin.db().collection('oauth_authorization_codes');
  }

  protected refreshTokens() {
    return this.firebaseAdmin.db().collection('oauth_refresh_tokens');
  }

  protected logCodeExchangeFailure(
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
}
