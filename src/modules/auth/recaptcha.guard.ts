import { CanActivate, ExecutionContext, HttpException, Inject, Injectable } from '@nestjs/common';
import { Request, Response } from 'express';
import { RuntimeLimitService } from '../../common/runtime-limit.service';
import { getClientIp } from '../../common/security-audit';
import { RecaptchaAction, RecaptchaService } from './recaptcha.service';

export const RECAPTCHA_ACTIONS: Readonly<Record<string, RecaptchaAction>> = Object.freeze({
    login: 'login',
    createPasswordSession: 'login',
    completeDeviceAuth: 'login',
    sendEmailVerificationCode: 'register',
    verifyEmailVerificationCode: 'register',
    requestPasswordReset: 'forgot_password',
});

@Injectable()
export class RecaptchaGuard implements CanActivate {
    constructor(
        @Inject(RecaptchaService) private readonly recaptcha: RecaptchaService,
        @Inject(RuntimeLimitService) private readonly limits: RuntimeLimitService,
    ) { }

    async canActivate(context: ExecutionContext): Promise<boolean> {
        const action = RECAPTCHA_ACTIONS[context.getHandler().name];
        if (!action) return true;
        const request = context.switchToHttp().getRequest<Request>();
        const response = context.switchToHttp().getResponse<Response>();
        const token: unknown = request.body?.recaptchaToken;
        // Remove before any auth operation or Firestore write can see the token.
        if (request.body && typeof request.body === 'object') delete request.body.recaptchaToken;
        const limit = await this.limits.reserve({
            collection: 'runtime_api_rate_limits',
            key: `recaptcha-auth:${getClientIp(request) || 'unknown'}`,
            limit: 20,
            windowMs: 60_000,
        });
        if (limit.limited) {
            response.setHeader('Retry-After', String(limit.retryAfterSeconds));
            throw new HttpException('Too many authentication attempts. Please try again later.', 429);
        }
        await this.recaptcha.verify(token, action);
        return true;
    }
}
