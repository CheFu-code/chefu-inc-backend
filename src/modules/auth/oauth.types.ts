import type { KeyObject } from 'node:crypto';

export type OAuthCodeDocument = {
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

export type RefreshTokenDocument = {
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

export type TokenClaims = {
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

export type AuthorizeParams = {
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

export type TokenPayload = {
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

export type JwtHeader = {
  alg?: unknown;
  jwk?: unknown;
  kid?: unknown;
  typ?: unknown;
};

export type JwtValidationPolicy = {
  audience: string;
  typ: TokenClaims['typ'];
};

export type SigningKeyStatus = 'active' | 'next' | 'retiring';

export type SigningKey = {
  kid: string;
  privateKey: KeyObject;
  publicKey: KeyObject;
  status: SigningKeyStatus;
};

export type DpopProof = {
  htm?: unknown;
  htu?: unknown;
  iat?: unknown;
  jti?: unknown;
  ath?: unknown;
};

export type DpopVerificationResult = {
  jkt: string;
  jti: string;
};

export type M2mClient = {
  allowedAudiences: string[];
  allowedScopes: string[];
  id: string;
  jwks: {
    keys: NodeJsonWebKey[];
  };
  rateLimitPerMinute: number;
};

export type NodeJsonWebKey = JsonWebKey & {
  alg?: string;
  kid?: string;
  key_ops?: string[];
  use?: string;
};
