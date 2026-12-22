import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Request } from 'express';
import { randomBytes } from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { auditRequestContext, hashForAudit } from '../../common/security-audit';
import { ChefuOauthClient } from '../apps/app-registry';
import { SESSION_COOKIE_NAME } from './session.constants';
import { assertOAuthInput } from './oauth-input';
import { OAuthGrantsBase } from './oauth-grants.base';
import type { AuthorizeParams } from './oauth.types';

export class OAuthAuthorizationBase extends OAuthGrantsBase {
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

  protected buildAuthorizationResponseRedirect({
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
    redirectUrl.searchParams.set('iss', this.issuer);
    return redirectUrl.toString();
  }

  protected shouldUseJarm(params: AuthorizeParams) {
    return this.jarmRequired || params.response_mode === 'jwt';
  }

  protected async validateAuthorizeParams(params: AuthorizeParams) {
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

  protected redirectError(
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
      url.searchParams.set('iss', this.issuer);
    }

    throw new BadRequestException({
      error,
      error_description: description,
      redirect_to: url.toString(),
    });
  }

  protected async getSessionUser(request: Request) {
    const sessionCookie = request.cookies?.[SESSION_COOKIE_NAME];
    if (!sessionCookie) return null;

    try {
      const decoded = await this.firebaseAdmin.auth().verifySessionCookie(sessionCookie, true);
      return decoded.uid && decoded.email && decoded.email_verified === true ? decoded : null;
    } catch {
      return null;
    }
  }

  protected buildLoginRedirect(params: AuthorizeParams, client: ChefuOauthClient) {
    const loginUrl = new URL('/login', this.accountUrl);
    loginUrl.searchParams.set('app', client.appId);
    // Match Account's non-secret navigation context without its extra redirect.
    loginUrl.searchParams.set('flow_id', randomBytes(16).toString('hex'));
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

  protected resolveScopes(scope: string | undefined, client: ChefuOauthClient) {
    const requested = (scope || 'openid profile email')
      .split(/\s+/)
      .map(item => item.trim())
      .filter(Boolean);
    const allowed = new Set(client.scopes);

    return [...new Set(requested)].filter(item => allowed.has(item));
  }

  protected supportedScopes() {
    return [
      ...new Set([
        ...this.appsService.oauthClients().flatMap(client => client.scopes),
        ...Array.from(this.m2mClients.values()).flatMap(client => client.allowedScopes),
      ]),
    ];
  }

  protected isRegisteredRedirectUri(redirectUri: string, client: ChefuOauthClient) {
    if (!client.redirectUris.includes(redirectUri)) return false;

    try {
      const url = new URL(redirectUri);
      return !url.hash && !url.username && !url.password;
    } catch {
      return false;
    }
  }
}
