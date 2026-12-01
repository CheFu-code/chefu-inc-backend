import { HttpException } from '@nestjs/common';
import type { Request } from 'express';
import { LRUCache } from 'lru-cache';
import { createHash } from 'node:crypto';
import type { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';
import { trustedBrowserLimits } from './trusted-browser-limits';
import { equalDeviceHash, parseDeviceToken, requestDeviceToken } from './trusted-device-token';
import { activeDevice, DeviceRecord } from './trusted-device.service';
const milliseconds = (value: unknown): number => {
    if (!value || typeof value !== 'object' || !('toMillis' in value) || typeof value.toMillis !== 'function')
        return 0;
    return value.toMillis();
};
type Owner = {
    email: string;
    expiresAt: number;
};
export class TrustedBrowserStatusReader {
    private inFlight = 0;
    private readonly cache = new LRUCache<string, Promise<Owner | null>>({ max: 1000, ttl: 30000 });
    constructor(private readonly firebase: FirebaseAdminService) { }
    async check(request: Request, _cookieName: string, emailValue?: unknown): Promise<{
        trusted: boolean;
    }> {
        if (emailValue !== undefined && (typeof emailValue !== 'string' || emailValue.length > 254))
            return { trusted: false };
        const email = typeof emailValue === 'string' ? emailValue.trim().toLowerCase() : '';
        if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
            return { trusted: false };
        const token = requestDeviceToken(request);
        const parsed = parseDeviceToken(token);
        if (!parsed)
            return { trusted: false };
        const hash = createHash('sha256').update(token).digest('hex');
        trustedBrowserLimits.reserve(`cookie:${hash}`, 12);
        let pending = this.cache.get(hash);
        if (!pending) {
            if (this.inFlight >= 8)
                throw new HttpException({ trusted: false, retryAfterSeconds: 2 }, 429);
            // This non-evictable process budget bounds cold database lookups
            // even if an attacker rotates cookies and IPs to evict LRU entries.
            trustedBrowserLimits.reserve('database', 100);
            this.inFlight++;
            pending = this.load(parsed).finally(() => { this.inFlight--; });
            this.cache.set(hash, pending);
            try {
                const owner = await pending;
                if (!owner && this.cache.get(hash) === pending)
                    this.cache.set(hash, pending, { ttl: 10000 });
            }
            catch (error) {
                if (this.cache.get(hash) === pending)
                    this.cache.delete(hash);
                throw error;
            }
        }
        const owner = await pending;
        return { trusted: Boolean(owner && owner.expiresAt > Date.now() && (!email || owner.email === email)) };
    }
    private async load(token: {
        id: string;
        tokenHash: string;
    }): Promise<Owner | null> {
        const firebase = this.firebase;
        const snapshot = await firebase.db().collection('auth_trusted_devices')
            .doc(token.id).get();
        const device = snapshot.data() as DeviceRecord | undefined;
        if (!equalDeviceHash(device?.tokenHash, token.tokenHash))
            return null;
        if (!snapshot.exists || typeof device?.uid !== 'string' || !device.uid || device.uid.includes('/') || device.revokedAt || milliseconds(device.expiresAt) <= Date.now())
            return null;
        let user;
        try {
            user = await firebase.auth().getUser(device.uid);
        }
        catch (error) {
            if ((error as {
                code?: string;
            }).code === 'auth/user-not-found')
                return null;
            throw error;
        }
        if (user.disabled || !user.emailVerified || !user.email)
            return null;
        const state = await firebase.db().collection('auth_trusted_device_state').doc(device.uid).get();
        if (!activeDevice(device, device.uid, state.data() || {}, user))
            return null;
        return { email: user.email.toLowerCase(), expiresAt: milliseconds(device.expiresAt) };
    }
}
const readers = new WeakMap<FirebaseAdminService, TrustedBrowserStatusReader>();
// Read-only UI hint, never an authorization result. Actual sign-in stays fresh.
export function trustedBrowserStatus(firebase: FirebaseAdminService, request: Request, cookieName: string, emailValue?: unknown) {
    let reader = readers.get(firebase);
    if (!reader) {
        reader = new TrustedBrowserStatusReader(firebase);
        readers.set(firebase, reader);
    }
    return reader.check(request, cookieName, emailValue);
}
