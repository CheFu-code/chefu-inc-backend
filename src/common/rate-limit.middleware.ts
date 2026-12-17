import { Injectable, Logger, NestMiddleware } from '@nestjs/common';
import { NextFunction, Request, Response } from 'express';
import { auditRequestContext, getClientIp } from './security-audit';
import { RuntimeLimitService } from './runtime-limit.service';
import { isTrustedBrowserStatusRequest, reserveTrustedBrowserRequest } from '../modules/auth/trusted-browser-limits';
import { isAuthPath, isPublicAuthMetadata } from './auth-ingress';

@Injectable()
export class RateLimitMiddleware implements NestMiddleware {
  private readonly logger = new Logger(RateLimitMiddleware.name);
  private readonly limit = Number(process.env.API_RATE_LIMIT_PER_MINUTE || 300);
  private readonly windowMs = Number(process.env.API_RATE_LIMIT_WINDOW_MS || 60_000);

  constructor(private readonly runtimeLimits: RuntimeLimitService) {}

  async use(request: Request, response: Response, next: NextFunction) {
    if (isTrustedBrowserStatusRequest(request)) {
      try {
        reserveTrustedBrowserRequest(request);
      } catch (error) {
        const retry = (error as { getResponse: () => { retryAfterSeconds: number } }).getResponse().retryAfterSeconds;
        response.setHeader('Cache-Control', 'private, no-store');
        response.setHeader('Retry-After', String(retry));
        response.status(429).json({ trusted: false, retryAfterSeconds: retry });
        return;
      }
      next();
      return;
    }
    if (
      request.method === 'OPTIONS' ||
      request.path === '/health' ||
      (['GET', 'HEAD'].includes(request.method) && isPublicAuthMetadata(request.path)) ||
      (['GET', 'HEAD'].includes(request.method) && request.path === '/.well-known/assetlinks.json')
    ) {
      next();
      return;
    }

    const googleAreaPath = /^\/shopyethu\/(?:areas\/[A-Za-z0-9_-]+|application\/areas\/suggestions)$/.test(request.path);
    // Google Places proxy routes have a shared per-IP budget to cap upstream usage.
    const isCheckoutInitialization = request.method === 'POST' && request.path.toLowerCase().replace(/\/+$/, '') === '/store/checkout/initialize';
    const limit = googleAreaPath || isCheckoutInitialization ? 120 : this.limit;
    const windowMs = googleAreaPath ? 60_000 : isCheckoutInitialization ? 15 * 60_000 : this.windowMs;
    const result = await this.runtimeLimits.reserve({
      collection: 'runtime_api_rate_limits',
      key: `${getClientIp(request) || 'unknown'}:${request.method}:${googleAreaPath ? '/shopyethu/places' : isCheckoutInitialization ? '/store/checkout/initialize' : isAuthPath(request.path) ? '/auth-budget' : request.path}`,
      limit,
      windowMs,
    });

    response.setHeader('RateLimit-Limit', String(limit));
    response.setHeader('RateLimit-Remaining', String(result.remaining));
    response.setHeader('RateLimit-Reset', String(result.retryAfterSeconds));

    if (!result.limited) {
      next();
      return;
    }

    response.setHeader('Retry-After', String(result.retryAfterSeconds));
    const auditContext = auditRequestContext(request);
    this.logger.warn(
      JSON.stringify({
        event: 'rate_limit_denied',
        method: request.method,
        path: auditContext.path,
        ipHash: auditContext.ipHash,
        retryAfterSeconds: result.retryAfterSeconds,
      }),
    );

    response.status(429).json({
      error: 'Too many requests. Please wait a moment and try again.',
    });
  }
}
