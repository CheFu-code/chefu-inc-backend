import { ForbiddenException } from '@nestjs/common';

export function assertRecentCredentialChange(authTime: number | undefined) {
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(authTime) || !authTime || authTime > now + 60 || now - authTime > 300) {
    throw new ForbiddenException({ code: 'recent_sign_in_required', message: 'Sign in again before changing your sign-in methods.' });
  }
}
