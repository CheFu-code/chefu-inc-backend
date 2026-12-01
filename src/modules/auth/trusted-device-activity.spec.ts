import assert from 'node:assert/strict';
import { test } from 'node:test';
import 'reflect-metadata';
import { AuthControllerBase } from './auth.controller.base';
import { trustedDeviceFixture } from './trusted-device.testing';
async function fixture(overrides: Record<string, unknown> = {}) {
    const f = trustedDeviceFixture();
    const id = await f.register();
    Object.assign(f.records.get(`auth_trusted_devices/${id}`)!, overrides);
    const controller = Object.create(AuthControllerBase.prototype) as any;
    controller.firebaseAdmin = f.firebase;
    return { ...f, controller };
}
void test('session trust reads never rotate or extend expiry', async () => {
    const f = await fixture();
    const before = JSON.stringify([...f.records]), writes = f.writes();
    assert.equal(await f.controller.isTrustedAuthDevice('alice', f.request), true);
    assert.equal(f.writes(), writes);
    assert.equal(JSON.stringify([...f.records]), before);
});
void test('storage failures require ordinary authentication', async () => {
    const f = await fixture();
    f.controller.firebaseAdmin = { auth: () => ({ getUser: async () => { throw new Error('unavailable'); } }) };
    assert.equal(await f.controller.isTrustedAuthDevice('alice', f.request), false);
});
void test('revoked, expired, or wrong-account devices never become trusted', async () => {
    for (const overrides of [
        { revokedAt: Date.now() - 1 },
        { expiresAt: Date.now() - 1 },
        { uid: 'someone-else' },
    ]) {
        const f = await fixture(overrides);
        const before = f.writes();
        assert.equal(await f.controller.isTrustedAuthDevice('alice', f.request), false);
        assert.equal(f.writes(), before);
    }
});
