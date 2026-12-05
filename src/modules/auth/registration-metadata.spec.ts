import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BadRequestException } from '@nestjs/common';
import { Timestamp } from 'firebase-admin/firestore';
import { AuthControllerBase } from './auth.controller.base';
import { normalizeRegistrationMetadata } from './registration-metadata';

const metadata = {
    registrationSource: 'web', registrationVersion: '0.1.0', deviceType: 'mobile',
    preferredLanguage: 'en', timezone: 'Africa/Johannesburg',
} as const;

void test('accepts optional metadata and whitelists only informational registration fields', () => {
    assert.equal(normalizeRegistrationMetadata(undefined), undefined);
    assert.equal(normalizeRegistrationMetadata({}), undefined);
    assert.deepEqual(normalizeRegistrationMetadata({ ...metadata, roles: ['admin'], uid: 'fake', registrationAppId: 'fake', registrationPlatform: 'mobile', registrationClientId: 'fake-mobile' }), metadata);
    assert.deepEqual(normalizeRegistrationMetadata({ preferredLanguage: 'en-za' }), { preferredLanguage: 'en-ZA' });
});

void test('rejects malformed or oversized metadata before registration side effects', () => {
    for (const invalid of [null, [], 'web', { registrationSource: 'other' },
        { registrationVersion: 'latest' }, { deviceType: 'watch' }, { timezone: 'not/a-zone' },
        { preferredLanguage: 'not a language' }, { preferredLanguage: true }, { timezone: 'x'.repeat(101) }]) {
        assert.throws(() => normalizeRegistrationMetadata(invalid), BadRequestException);
    }
});

void test('profile synchronization saves registration context without overwriting it on subsequent sign-ins', async () => {
    for (const existingMetadata of [undefined, { registrationSource: 'android' }]) {
        const writes: Record<string, unknown>[] = [];
        const appRef = { get: async () => ({ exists: false }) };
        const userRef = {
            get: async () => ({ data: () => ({ createdAt: Timestamp.now(), roles: ['user'], metadata: existingMetadata }) }),
            collection: () => ({ doc: () => appRef }),
        };
        const controller = Object.assign(Object.create(AuthControllerBase.prototype), {
            firebaseAdmin: { db: () => ({
                collection: () => ({ doc: () => userRef }),
                batch: () => ({ set: (_ref: unknown, value: Record<string, unknown>) => writes.push(value), commit: async () => {} }),
            }) },
            securityEvents: { recordAccountActivity: async () => {} },
        });
        await controller.ensureUserProfile({ uid: 'uid', email: 'alice@example.test' }, 'root', undefined, metadata);
        assert.equal(writes.length, 2);
        assert.deepEqual(writes[1].metadata, metadata, 'new app profile retains its registration context');
        assert.deepEqual(writes[0].metadata, existingMetadata ? undefined : metadata);
        writes.length = 0;
        await controller.ensureUserProfile({ uid: 'uid', email: 'alice@example.test' }, 'root');
        assert.equal(writes[0].metadata, undefined);
        assert.deepEqual(writes[0].roles, ['user']);
        assert.equal(writes[1].metadata, undefined);
    }
});
