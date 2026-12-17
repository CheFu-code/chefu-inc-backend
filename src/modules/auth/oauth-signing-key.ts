import type { KeyObject } from 'node:crypto';

export function assertOAuthSigningKey(key: KeyObject) {
  const bits = key.asymmetricKeyDetails?.modulusLength || 0;
  if (key.asymmetricKeyType !== 'rsa' || bits < 2048 || bits > 8192) {
    throw new Error('OAuth RS256 signing keys must use RSA with 2048–8192 bits.');
  }
}
