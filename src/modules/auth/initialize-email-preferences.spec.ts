import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Timestamp } from 'firebase-admin/firestore';
import { AuthControllerBase } from './auth.controller.base';
import { defaultNotificationPreferences } from '../notifications/notification-preferences';
import type { RegistrationMetadata } from './registration-metadata';

function fixture(preferences?: Record<string, boolean>, exists = true) {
    const stored: { createdAt: Timestamp; emailPreferences?: Record<string, boolean>; acquisition?: Record<string, unknown> } = {
        createdAt: Timestamp.now(), emailPreferences: preferences,
    };
    const preferenceWrites: Record<string, boolean>[] = [];
    let beforeInitialization: (() => void) | undefined;
    let initializationError: Error | undefined;
    const appRef = { get: async () => ({ exists: false, data: () => undefined }) };
    const userRef = {
        get: async () => ({ exists, data: () => ({ ...stored }) }),
        collection: () => ({ doc: () => appRef }),
    };
    const db = {
        collection: () => ({ doc: () => userRef }),
        batch: () => ({ set() {}, commit: async () => { exists = true; beforeInitialization?.(); } }),
        runTransaction: async (task: (transaction: unknown) => Promise<void>) => {
            if (initializationError) throw initializationError;
            return task({
                get: () => userRef.get(),
                set: (_ref: unknown, data: { emailPreferences?: Record<string, boolean>; acquisition?: Record<string, unknown> }, options: { merge: boolean }) => {
                    assert.equal(options.merge, true);
                    if (data.emailPreferences) {
                        preferenceWrites.push(data.emailPreferences);
                        stored.emailPreferences = { ...stored.emailPreferences, ...data.emailPreferences };
                    }
                    if (data.acquisition) stored.acquisition = data.acquisition;
                },
            });
        },
    };
    const controller = Object.assign(Object.create(AuthControllerBase.prototype), {
        firebaseAdmin: { db: () => db },
        securityEvents: { recordAccountActivity: async () => {} },
    });
    return { stored, preferenceWrites,
        beforeInitialization: (callback: () => void) => { beforeInitialization = callback; },
        failInitialization: () => { initializationError = new Error('preference write failed'); },
        signIn: (signupSession = false, metadata?: RegistrationMetadata) => controller.ensureUserProfile({ uid: 'alice', email: 'alice@example.test' }, 'root', undefined, metadata, signupSession),
    };
}

void test('new OAuth profiles and password signups persist the complete defaults', async () => {
    for (const signupSession of [false, true]) {
        const state = fixture(undefined, signupSession);
        await state.signIn(signupSession);
        assert.deepEqual(state.stored.emailPreferences, defaultNotificationPreferences);
        assert.equal(state.stored.emailPreferences?.security, true);
        assert.equal(state.stored.emailPreferences?.general, true);
        assert.equal(state.stored.emailPreferences?.newsletters, false);
        assert.equal(state.preferenceWrites.length, 1);
    }
});

void test('ordinary sign-in does not backfill an existing incomplete profile', async () => {
    const state = fixture({ newsletters: false });
    await state.signIn();
    assert.deepEqual(state.stored.emailPreferences, { newsletters: false });
    assert.equal(state.preferenceWrites.length, 0);
});

void test('registration retries preserve saved choices and only fill missing fields', async () => {
    const state = fixture({ marketing: true, newsletters: false, general: false });
    await state.signIn(true);
    assert.deepEqual(state.stored.emailPreferences, {
        ...defaultNotificationPreferences, marketing: true, general: false, companyNews: true, promotions: true,
    });
    assert.equal('newsletters' in state.preferenceWrites[0], false);
    assert.equal('general' in state.preferenceWrites[0], false);
    await state.signIn(true);
    assert.equal(state.preferenceWrites.length, 1);
});

void test('initialization preserves choices changed after the initial profile read', async () => {
    const state = fixture(undefined, false);
    state.beforeInitialization(() => { state.stored.emailPreferences = { newsletters: true, general: false }; });
    await state.signIn();
    assert.equal(state.stored.emailPreferences?.newsletters, true);
    assert.equal(state.stored.emailPreferences?.general, false);
});

void test('a failed preference write prevents signup session completion', async () => {
    const state = fixture(undefined, false);
    state.failInitialization();
    await assert.rejects(state.signIn(), /preference write failed/);
});

void test('signup persists acquisition while existing account sign-ins leave it alone', async () => {
    const state = fixture();
    await state.signIn(true, { acquisition: { source: 'newsletter', campaign: 'launch' } });
    assert.equal(state.stored.acquisition?.source, 'newsletter');
    await state.signIn(false, { acquisition: { source: 'other' } });
    assert.equal(state.stored.acquisition?.source, 'newsletter');
    const existing = fixture();
    await existing.signIn(false, { acquisition: { source: 'newsletter' } });
    assert.equal(existing.stored.acquisition, undefined);
});
