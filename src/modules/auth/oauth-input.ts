import { BadRequestException, UnauthorizedException } from '@nestjs/common';

// Inline TypeScript route types do not validate JSON or duplicate query fields.
export function assertOAuthInput(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new BadRequestException('Invalid OAuth parameters.');
  }
  const entries = Object.entries(value);
  if (entries.length > 32 || entries.some(([key, field]) => key.length > 128 ||
      (field !== undefined && (typeof field !== 'string' || field.length > 16_384)))) {
    throw new BadRequestException('OAuth parameters must be bounded strings.');
  }
}

export function parseOAuthJwt(token: string) {
  if (typeof token !== 'string' || token.length > 16_384) throw new UnauthorizedException('Malformed JWT.');
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part)) || parts[2].length > 1366) {
    throw new UnauthorizedException('Malformed JWT.');
  }
  try {
    const [headerSegment, payloadSegment, signatureSegment] = parts;
    const object = (segment: string): Record<string, unknown> => {
      const bytes = Buffer.from(segment, 'base64url');
      if (bytes.toString('base64url') !== segment) throw new Error();
      const value: unknown = JSON.parse(bytes.toString('utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
      return value as Record<string, unknown>;
    };
    const signature = Buffer.from(signatureSegment, 'base64url');
    if (signature.toString('base64url') !== signatureSegment) throw new Error();
    const header = object(headerSegment);
    if (header.crit !== undefined || header.b64 !== undefined) throw new Error();
    return { header, payload: object(payloadSegment), signature,
      signingInput: `${headerSegment}.${payloadSegment}` };
  } catch { throw new UnauthorizedException('Malformed JWT.'); }
}
