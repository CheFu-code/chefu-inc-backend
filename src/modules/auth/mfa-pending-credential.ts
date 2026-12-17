import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';

const prefix = 'chefu-mfa-v1';
const ttl = 5 * 60;
function signature(payload: string) {
  const secret = process.env.AUTH_SESSION_SECRET || process.env.SESSION_COOKIE_SECRET;
  if (!secret || secret.length < 32) throw new ServiceUnavailableException('Authentication is temporarily unavailable.');
  return createHmac('sha256', secret).update(`${prefix}:${payload}`).digest('base64url');
}

// An opaque credential for existing clients. It binds recovery to the password
// step without persisting another challenge or trusting a caller-supplied email.
export function sealMfaCredential(credential: string, email: string, now = Math.floor(Date.now() / 1000)) {
  if (typeof credential !== 'string' || !credential || credential.length > 8192) throw new UnauthorizedException('Invalid MFA challenge.');
  const payload = Buffer.from(JSON.stringify({ credential, email: email.toLowerCase(), iat: now, exp: now + ttl })).toString('base64url');
  return `${prefix}.${payload}.${signature(payload)}`;
}

export function openMfaCredential(value: unknown, email: string, requireSealed = false, now = Math.floor(Date.now() / 1000)) {
  if (typeof value !== 'string' || !value || value.length > 16_384) throw new UnauthorizedException('Start sign-in again.');
  // During rollout, raw provider credentials can still finish TOTP because
  // Firebase verifies that factor. Recovery always requires the signed binding.
  if (!value.startsWith(`${prefix}.`)) {
    if (requireSealed) throw new UnauthorizedException('Start sign-in again before using a recovery code.');
    return value;
  }
  const parts = value.split('.');
  if (parts.length !== 3 || !/^[A-Za-z0-9_-]+$/.test(parts[1]) || !/^[A-Za-z0-9_-]{43}$/.test(parts[2])) throw new UnauthorizedException('Invalid MFA challenge.');
  const expected = Buffer.from(signature(parts[1]));
  const actual = Buffer.from(parts[2]);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new UnauthorizedException('Invalid MFA challenge.');
  try {
    const data = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (!data || data.email !== email.toLowerCase() || typeof data.credential !== 'string' ||
        !data.credential || data.credential.length > 8192 || !Number.isSafeInteger(data.iat) ||
        !Number.isSafeInteger(data.exp) || data.iat > now + 30 || data.exp <= now || data.exp - data.iat !== ttl) throw new Error();
    return data.credential as string;
  } catch { throw new UnauthorizedException('MFA challenge expired or belongs to another account. Start sign-in again.'); }
}
