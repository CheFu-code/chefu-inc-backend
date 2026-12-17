import { BadRequestException } from '@nestjs/common';
import isEmail from 'validator/lib/isEmail';

// Passwords are opaque: never trim, normalize or coerce their contents.
// Match Firebase's documented 4096-character sign-in maximum. Registration
// keeps its existing, stricter password policy.
export function passwordCredentials(body: { email?: unknown; password?: unknown }) {
  const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = typeof body?.password === 'string' ? body.password : '';
  if (!email || email.length > 254 || !isEmail(email) || !password || password.length > 4096) {
    throw new BadRequestException('Enter a valid email and password.');
  }
  return { email, password };
}
