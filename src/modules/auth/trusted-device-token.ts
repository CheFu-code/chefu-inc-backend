import { ServiceUnavailableException } from '@nestjs/common';
import type { Request, Response } from 'express';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
export const TRUSTED_DEVICE_TTL_MS = 90 * 24 * 60 * 60000;
export const LEGACY_TRUST_COOKIE = 'chefu_trusted_device';
export const trustedDeviceCookieName = () => process.env.NODE_ENV === 'production'
    ? '__Host-chefu_trusted_device' : LEGACY_TRUST_COOKIE;
export const deviceMilliseconds = (value: unknown): number => {
    if (!value || typeof value !== 'object' || !('toMillis' in value) || typeof value.toMillis !== 'function')
        return 0;
    return value.toMillis();
};
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const signature = (payload: string) => {
    const secret = process.env.AUTH_SESSION_SECRET || process.env.SESSION_COOKIE_SECRET;
    if (!secret || secret.length < 32)
        throw new ServiceUnavailableException('Browser trust is unavailable.');
    return createHmac('sha256', secret).update(`chefu-trusted-browser:v2:${payload}`).digest('base64url');
};
export const equalDeviceHash = (left: unknown, right: string) => {
    if (typeof left !== 'string')
        return false;
    const a = Buffer.from(left), b = Buffer.from(right);
    return a.length === b.length && timingSafeEqual(a, b);
};
export function generateDeviceToken(id = randomBytes(16).toString('hex')) {
    const secret = randomBytes(32).toString('base64url');
    const payload = `v2.${id}.${secret}`;
    return { id, tokenHash: hash(secret), cookie: `${payload}.${signature(payload)}` };
}
export function parseDeviceToken(value: unknown) {
    if (typeof value !== 'string' || value.length > 200)
        return null;
    const parts = value.split('.');
    if (parts.length !== 4 || parts[0] !== 'v2' || !/^[a-f0-9]{32}$/.test(parts[1]) ||
        !/^[A-Za-z0-9_-]{43}$/.test(parts[2]) || !/^[A-Za-z0-9_-]{43}$/.test(parts[3]))
        return null;
    if (!equalDeviceHash(parts[3], signature(parts.slice(0, 3).join('.'))))
        return null;
    return { id: parts[1], tokenHash: hash(parts[2]) };
}
export const requestDeviceToken = (request: Request) => request.cookies?.[trustedDeviceCookieName()];
export function setDeviceCookie(response: Response, token: string, expiresAt: number) {
    response.cookie(trustedDeviceCookieName(), token, {
        httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', path: '/',
        expires: new Date(expiresAt), maxAge: Math.max(0, expiresAt - Date.now()),
    });
}
export function clearDeviceCookie(response: Response) {
    const secure = process.env.NODE_ENV === 'production';
    response.clearCookie(trustedDeviceCookieName(), { httpOnly: true, secure, sameSite: 'lax', path: '/' });
    response.clearCookie(LEGACY_TRUST_COOKIE, { path: '/' });
    if (secure && process.env.AUTH_COOKIE_DOMAIN) {
        response.clearCookie(LEGACY_TRUST_COOKIE, { path: '/', domain: process.env.AUTH_COOKIE_DOMAIN });
    }
}
export function identifyBrowser(agent: string) {
    const browserName = /Edg\//.test(agent) ? 'Microsoft Edge' : /Firefox\//.test(agent) ? 'Firefox'
        : /Chrome\//.test(agent) ? 'Chrome' : /Safari\//.test(agent) ? 'Safari' : 'Unknown browser';
    const operatingSystem = /iPhone|iPad/.test(agent) ? 'iOS' : /Android/.test(agent) ? 'Android'
        : /Windows/.test(agent) ? 'Windows' : /Macintosh|Mac OS/.test(agent) ? 'macOS'
            : /Linux/.test(agent) ? 'Linux' : 'Unknown operating system';
    const deviceType = /iPad|Tablet/.test(agent) ? 'tablet' : /Mobile|iPhone|Android/.test(agent) ? 'mobile' : 'desktop';
    return { browserName, operatingSystem, deviceType, deviceName: `${browserName} on ${operatingSystem}` };
}
