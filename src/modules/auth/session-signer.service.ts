import { Injectable } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'crypto';
import {
  SESSION_META_AUDIENCE,
  SESSION_META_ISSUER,
  SESSION_MAX_AGE_SECONDS,
  SessionMeta,
} from './session.constants';

@Injectable()
export class SessionSignerService {
  sign(meta: SessionMeta) {
    const payload = this.base64UrlEncode(JSON.stringify(meta));
    const signature = this.createSignature(payload);
    return `${payload}.${signature}`;
  }

  verify(value?: string): SessionMeta | null {
    if (typeof value !== 'string' || value.length > 8192) return null;

    const segments = value.split('.');
    if (segments.length !== 2) return null;
    const [payload, signature] = segments;
    if (!/^[A-Za-z0-9_-]+$/.test(payload) || !/^[A-Za-z0-9_-]{43}$/.test(signature)) return null;

    const expected = this.createSignature(payload);
    const actualBuffer = Buffer.from(signature);
    const expectedBuffer = Buffer.from(expected);

    if (
      actualBuffer.length !== expectedBuffer.length ||
      !timingSafeEqual(actualBuffer, expectedBuffer)
    ) {
      return null;
    }

    try {
      const meta = JSON.parse(
        Buffer.from(payload, 'base64url').toString('utf8'),
      ) as Partial<SessionMeta>;

      if (!meta || typeof meta !== 'object' || Array.isArray(meta) || !this.isValidSessionMeta(meta)) return null;

      return meta;
    } catch {
      return null;
    }
  }

  private createSignature(payload: string) {
    return createHmac('sha256', this.getSecret())
      .update(payload)
      .digest('base64url');
  }

  private base64UrlEncode(value: string) {
    return Buffer.from(value, 'utf8').toString('base64url');
  }

  private getSecret() {
    const secret =
      process.env.AUTH_SESSION_SECRET ||
      process.env.SESSION_COOKIE_SECRET ||
      process.env.FIREBASE_SERVICE_ACCOUNT;

    if (!secret) {
      throw new Error('AUTH_SESSION_SECRET is not configured.');
    }

    return secret;
  }

  private isValidSessionMeta(meta: Partial<SessionMeta>): meta is SessionMeta {
    const now = Math.floor(Date.now() / 1000);
    const maxAgeSeconds = SESSION_MAX_AGE_SECONDS;
    const { exp, iat } = meta;

    return (
      meta.aud === SESSION_META_AUDIENCE &&
      meta.iss === SESSION_META_ISSUER &&
      typeof meta.uid === 'string' &&
      meta.uid.length > 0 &&
      meta.uid.length <= 128 &&
      typeof meta.email === 'string' &&
      meta.email.length > 0 && meta.email.length <= 254 &&
      Array.isArray(meta.roles) &&
      meta.roles.length <= 100 &&
      meta.roles.every(role => typeof role === 'string' && role.length <= 128) &&
      typeof iat === 'number' &&
      typeof exp === 'number' &&
      Number.isInteger(iat) &&
      Number.isInteger(exp) &&
      iat <= now + 60 &&
      iat > 0 && exp > iat &&
      exp > now &&
      exp - iat <= maxAgeSeconds
    );
  }
}
