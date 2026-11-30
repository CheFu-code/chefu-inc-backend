import { BadRequestException, ForbiddenException, Injectable, ServiceUnavailableException } from '@nestjs/common';

export type RecaptchaAction = 'login' | 'register' | 'forgot_password' | 'reset_password';

@Injectable()
export class RecaptchaService {
    async verify(token: unknown, expectedAction: RecaptchaAction): Promise<void> {
        if (token === undefined || token === null || token === '') {
            throw new BadRequestException('Security verification is required. Please try again.');
        }
        if (typeof token !== 'string' || !token.trim() || token.length > 16384) {
            throw new ForbiddenException('Security verification failed. Please try again.');
        }
        const secret = process.env.RECAPTCHA_SECRET_KEY?.trim();
        const hostnames = (process.env.RECAPTCHA_ALLOWED_HOSTNAMES || '')
            .split(',').map(host => host.trim().toLowerCase()).filter(Boolean);
        const scoreSetting = process.env.RECAPTCHA_MIN_SCORE ?? '0.5';
        const minimumScore = Number(scoreSetting);
        if (!secret || !hostnames.length || !scoreSetting.trim() ||
            !Number.isFinite(minimumScore) || minimumScore < 0 || minimumScore > 1 ||
            hostnames.some(host => !/^[a-z0-9.-]+$/.test(host))) {
            throw new ServiceUnavailableException('Security verification is temporarily unavailable.');
        }

        let result: Record<string, unknown>;
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 5000);
        try {
            const response = await fetch('https://www.google.com/recaptcha/api/siteverify', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({ secret, response: token }),
                signal: controller.signal,
                redirect: 'error',
            });
            if (!response.ok) throw new Error('Verification service unavailable');
            const data: unknown = await response.json();
            if (!data || typeof data !== 'object' || Array.isArray(data)) {
                throw new Error('Invalid verification response');
            }
            result = data as Record<string, unknown>;
        } catch {
            throw new ServiceUnavailableException('Security verification is temporarily unavailable.');
        } finally {
            clearTimeout(timeout);
        }
        const codes = result['error-codes'];
        if (Array.isArray(codes) && codes.some(code =>
            ['missing-input-secret', 'invalid-input-secret', 'bad-request'].includes(code))) {
            throw new ServiceUnavailableException('Security verification is temporarily unavailable.');
        }
        const timestamp = typeof result.challenge_ts === 'string' ? Date.parse(result.challenge_ts) : NaN;
        // Google enforces single use across instances; never retry or persist tokens.
        if (result.success !== true || result.action !== expectedAction ||
            typeof result.hostname !== 'string' || !hostnames.includes(result.hostname.toLowerCase()) ||
            typeof result.score !== 'number' || !Number.isFinite(result.score) ||
            result.score < minimumScore || result.score > 1 ||
            !Number.isFinite(timestamp) || Date.now() - timestamp > 120_000 || timestamp > Date.now() + 10_000) {
            throw new ForbiddenException('Security verification failed. Please try again.');
        }
    }
}
