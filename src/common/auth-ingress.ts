import type { NextFunction, Request, Response } from 'express';
import { LRUCache } from 'lru-cache';
import express from 'express';

export function createAuthBodyParser() {
  const json = express.json({ limit: '64kb', inflate: false });
  const form = express.urlencoded({ extended: false, limit: '64kb', parameterLimit: 64, inflate: false });
  return (request: Request, response: Response, next: NextFunction) => {
    if (!isAuthPath(request.path)) return next();
    json(request, response, error => error ? next(error) : form(request, response, next));
  };
}

export function authPath(path: string) {
  try { return decodeURIComponent(path).replace(/\/+/g, '/').replace(/\/$/, '').toLowerCase(); }
  catch { return path.toLowerCase(); }
}

export function isAuthPath(path: string) {
  const normalized = authPath(path);
  return /^\/(auth|oauth)(\/|$)/.test(normalized) || isPublicAuthMetadata(normalized);
}

export function isPublicAuthMetadata(path: string) {
  return ['/oauth/jwks', '/.well-known/jwks.json', '/.well-known/openid-configuration',
    '/.well-known/oauth-authorization-server'].includes(authPath(path));
}

// A cheap, bounded first line before parsers, the app registry and distributed
// counters. Distributed security/replay enforcement remains authoritative.
export function createAuthIngressMiddleware(options: { maxInFlight?: number; perMinute?: number; now?: () => number } = {}) {
  const buckets = new LRUCache<string, { count: number; resetAt: number }>({ max: 10_000, ttl: 60_000 });
  const now = options.now || Date.now;
  let inFlight = 0;
  return (request: Request, response: Response, next: NextFunction) => {
    if (!isAuthPath(request.path)) return next();
    const publicRead = ['GET', 'HEAD'].includes(request.method) && isPublicAuthMetadata(request.path);
    if (!publicRead) {
      response.setHeader('Cache-Control', 'private, no-store');
      response.setHeader('Pragma', 'no-cache');
    }
    const reject = (status: number, message: string) => {
      response.setHeader('Cache-Control', 'private, no-store');
      response.status(status).json({ statusCode: status, message });
    };
    const contentLength = request.headers['content-length'];
    const isStructuredBody = /^(application\/(?:[\w.-]+\+)?json|application\/x-www-form-urlencoded)(?:;|$)/i
      .test(request.headers['content-type'] || '');
    if (request.originalUrl.length > 8192 ||
        (request.headers.authorization?.length || 0) > 16_384 ||
        String(request.headers.dpop || '').length > 16_384 ||
        (request.headers.origin?.length || 0) > 2048 ||
        (isStructuredBody && contentLength && (!/^\d+$/.test(contentLength) || Number(contentLength) > 65_536))) {
      return reject(413, 'Authentication request is too large.');
    }
    // Express applies configured proxy trust before exposing request.ip.
    const key = request.ip || request.socket?.remoteAddress || 'unknown';
    const time = now();
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= time) {
      bucket = { count: 0, resetAt: time + 60_000 };
      buckets.set(key, bucket);
    }
    if (++bucket.count > (options.perMinute ?? 300)) {
      response.setHeader('Retry-After', String(Math.max(1, Math.ceil((bucket.resetAt - time) / 1000))));
      return reject(429, 'Too many authentication requests. Please wait and try again.');
    }
    if (inFlight >= (options.maxInFlight ?? 256)) {
      response.setHeader('Retry-After', '1');
      return reject(503, 'Authentication is busy. Please try again shortly.');
    }
    inFlight++;
    let released = false;
    const release = () => { if (!released) { released = true; inFlight--; } };
    response.once('finish', release);
    response.once('close', release);
    next();
  };
}
