import { BadRequestException, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import type { Request, Response } from 'express';
import type { UserRecord } from 'firebase-admin/auth';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { randomBytes } from 'node:crypto';
import { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';
import { clearDeviceCookie, equalDeviceHash, generateDeviceToken, identifyBrowser, deviceMilliseconds as ms, parseDeviceToken, requestDeviceToken, setDeviceCookie, TRUSTED_DEVICE_TTL_MS, trustedDeviceCookieName, } from './trusted-device-token';
export type VerifiedDeviceFactor = {
    uid: string;
    factor: 'totp' | 'email_otp';
    verifiedAt: number;
};
export type DeviceRecord = {
    uid: string;
    version: number;
    tokenHash: string;
    trustGeneration: string;
    createdAt: Timestamp;
    lastSeenAt: Timestamp;
    expiresAt: Timestamp;
    revokedAt: Timestamp | null;
    credentialBoundaryMs: number;
    factor: string;
    browserName: string;
    operatingSystem: string;
    deviceType: string;
};
type DeviceState = {
    trustGeneration?: string;
    sessionOnlyValidAfterMs?: number;
};
export function activeDevice(device: Partial<DeviceRecord> | undefined, uid: string, state: DeviceState, user: UserRecord) {
    const createdAt = ms(device?.createdAt), expiresAt = ms(device?.expiresAt);
    const boundary = Date.parse(user.tokensValidAfterTime || '');
    return Boolean(device && device.version === 2 && device.uid === uid && !device.revokedAt &&
        ['totp', 'email_otp'].includes(device.factor || '') && !user.disabled && user.emailVerified &&
        (!(user.multiFactor?.enrolledFactors.length) || device.factor === 'totp') &&
        device.trustGeneration === (state.trustGeneration || 'initial') &&
        createdAt > 0 && createdAt <= Date.now() && expiresAt > Date.now() &&
        expiresAt <= createdAt + TRUSTED_DEVICE_TTL_MS && Number.isFinite(boundary) &&
        (device.credentialBoundaryMs === boundary || state.sessionOnlyValidAfterMs === boundary));
}
@Injectable()
export class TrustedDeviceService {
    constructor(
    @Inject(FirebaseAdminService)
    private readonly firebase: FirebaseAdminService) { }
    private devices() { return this.firebase.db().collection('auth_trusted_devices'); }
    private state(uid: string) { return this.firebase.db().collection('auth_trusted_device_state').doc(uid); }
    async register(uid: string, proof: VerifiedDeviceFactor, request: Request, response: Response) {
        if (!proof || proof.uid !== uid || !['totp', 'email_otp'].includes(proof.factor) ||
            !Number.isFinite(proof.verifiedAt) || proof.verifiedAt > Date.now() || Date.now() - proof.verifiedAt > 5 * 60000) {
            throw new UnauthorizedException('Verify a second factor before trusting this browser.');
        }
        const user = await this.firebase.auth().getUser(uid);
        if (user.disabled || !user.emailVerified ||
            (proof.factor === 'email_otp' && (user.multiFactor?.enrolledFactors.length || 0) > 0) ||
            (proof.factor === 'totp' && !(user.multiFactor?.enrolledFactors.length))) {
            throw new UnauthorizedException('Verify your authenticator before trusting this browser.');
        }
        const credentialBoundaryMs = Date.parse(user.tokensValidAfterTime || '');
        if (!Number.isFinite(credentialBoundaryMs))
            throw new UnauthorizedException('Sign in again.');
        if (proof.verifiedAt < Math.floor(credentialBoundaryMs / 1000) * 1000) {
            throw new UnauthorizedException('Verify again after your credentials changed.');
        }
        const now = Date.now(), expiresAt = proof.verifiedAt + TRUSTED_DEVICE_TTL_MS;
        const token = generateDeviceToken();
        const metadata = identifyBrowser(String(request.headers['user-agent'] || '').slice(0, 300));
        await this.firebase.db().runTransaction(async (tx) => {
            const [state, devices] = await Promise.all([
                tx.get(this.state(uid)), tx.get(this.devices().where('uid', '==', uid)),
            ]);
            const active = devices.docs.filter(doc => activeDevice(doc.data(), uid, state.data() || {}, user));
            if (active.length >= 20)
                throw new BadRequestException('Remove a trusted browser before adding another (maximum 20).');
            tx.create(this.devices().doc(token.id), {
                version: 2, uid, deviceId: token.id, tokenHash: token.tokenHash,
                trustGeneration: state.data()?.trustGeneration || 'initial', credentialBoundaryMs,
                factor: proof.factor, ...metadata, createdAt: Timestamp.fromMillis(proof.verifiedAt),
                lastSeenAt: Timestamp.fromMillis(now), expiresAt: Timestamp.fromMillis(expiresAt), revokedAt: null,
            });
        });
        setDeviceCookie(response, token.cookie, expiresAt);
        return token.id;
    }
    // Rotation consumes the current secret atomically. A losing concurrent request
    // must complete MFA; it never receives the winner's new secret or clears its cookie.
    async verify(uid: string, request: Request, response?: Response) {
        const token = parseDeviceToken(requestDeviceToken(request));
        if (!token)
            return false;
        const user = await this.firebase.auth().getUser(uid);
        const replacement = response ? generateDeviceToken(token.id) : null;
        const expiresAt = await this.firebase.db().runTransaction(async (tx) => {
            const ref = this.devices().doc(token.id);
            const [snapshot, stateSnapshot] = await Promise.all([tx.get(ref), tx.get(this.state(uid))]);
            const device = snapshot.data() as DeviceRecord | undefined;
            if (!activeDevice(device, uid, stateSnapshot.data() || {}, user) || !equalDeviceHash(device?.tokenHash, token.tokenHash)) {
                const boundary = Date.parse(user.tokensValidAfterTime || '');
                if (device?.uid === uid && !device.revokedAt && equalDeviceHash(device.tokenHash, token.tokenHash) &&
                    Number.isFinite(boundary) && device.credentialBoundaryMs !== boundary &&
                    stateSnapshot.data()?.sessionOnlyValidAfterMs !== boundary) {
                    tx.update(ref, { revokedAt: Timestamp.now() });
                }
                return 0;
            }
            if (replacement)
                tx.update(ref, { tokenHash: replacement.tokenHash, lastSeenAt: Timestamp.now(),
                    rotatedAt: FieldValue.serverTimestamp() });
            return ms(device?.expiresAt);
        });
        if (!expiresAt)
            return false;
        if (replacement && response) {
            setDeviceCookie(response, replacement.cookie, expiresAt);
            request.cookies[trustedDeviceCookieName()] = replacement.cookie;
        }
        return true;
    }
    async list(uid: string, request: Request) {
        const user = await this.firebase.auth().getUser(uid);
        const [stateSnapshot, devices] = await Promise.all([this.state(uid).get(), this.devices().where('uid', '==', uid).get()]);
        const token = parseDeviceToken(requestDeviceToken(request));
        const state = stateSnapshot.data() || {};
        return { devices: devices.docs.filter(doc => activeDevice(doc.data(), uid, state, user))
                .map(doc => {
                const device = doc.data() as DeviceRecord;
                return { id: doc.id, deviceName: `${device.browserName} on ${device.operatingSystem}`,
                    browserName: device.browserName, operatingSystem: device.operatingSystem, deviceType: device.deviceType,
                    createdAt: ms(device.createdAt), lastSeenAt: ms(device.lastSeenAt), expiresAt: ms(device.expiresAt),
                    isCurrent: token?.id === doc.id && equalDeviceHash(device.tokenHash, token.tokenHash) };
            }).sort((a, b) => b.lastSeenAt - a.lastSeenAt) };
    }
    async revoke(uid: string, deviceId?: string, all = false) {
        if (!all && (!deviceId || !/^[a-f0-9]{32,64}$/.test(deviceId)))
            throw new BadRequestException('Trusted browser not found.');
        return this.firebase.db().runTransaction(async (tx) => {
            // Read state and owner records in the same transaction as registration/rotation.
            await tx.get(this.state(uid));
            const documents = all ? (await tx.get(this.devices().where('uid', '==', uid))).docs
                : [await tx.get(this.devices().doc(deviceId!))];
            if (!all && (!documents[0].exists || documents[0].data()?.uid !== uid))
                throw new BadRequestException('Trusted browser not found.');
            const active = documents.filter(doc => doc.exists && !doc.data()?.revokedAt);
            if (all)
                tx.set(this.state(uid), { trustGeneration: randomBytes(16).toString('hex'), updatedAt: FieldValue.serverTimestamp() }, { merge: true });
            // Generation invalidation also covers old accounts with >400 legacy rows.
            for (const doc of active.slice(0, 400))
                tx.update(doc.ref, { revokedAt: Timestamp.now() });
            return active.length;
        });
    }
    async revokeForCredentialChange(uid: string) {
        const user = await this.firebase.auth().getUser(uid);
        const boundary = Date.parse(user.tokensValidAfterTime || '');
        if (!Number.isFinite(boundary))
            return;
        await this.firebase.db().runTransaction(async (tx) => {
            const [state, devices] = await Promise.all([tx.get(this.state(uid)), tx.get(this.devices().where('uid', '==', uid))]);
            if (state.data()?.sessionOnlyValidAfterMs === boundary)
                return;
            for (const doc of devices.docs.filter(doc => {
                const data = doc.data();
                return !data.revokedAt && (data.version === 2 ? data.credentialBoundaryMs !== boundary : ms(data.createdAt) < boundary);
            }).slice(0, 400))
                tx.update(doc.ref, { revokedAt: Timestamp.now() });
        });
    }
    async cleanupExpired() {
        const snapshot = await this.devices().where('expiresAt', '<=', Timestamp.now()).limit(400).get();
        if (!snapshot.empty) {
            const batch = this.firebase.db().batch();
            snapshot.docs.forEach(doc => batch.delete(doc.ref));
            await batch.commit();
        }
        return snapshot.size;
    }
    clearCookie(response: Response) { clearDeviceCookie(response); }
}
