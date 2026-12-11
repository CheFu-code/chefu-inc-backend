import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { Timestamp } from 'firebase-admin/firestore';
import { reminderFixture } from './signup-reminders.testing';
import { SignupReminderWorker, REMINDER_CRON } from './signup-reminder-worker';
import { REMINDERS_COLLECTION, REMINDER_RETENTION_MS } from './signup-reminder-policy';
import { AuthSignupSendRoutes } from '../auth/auth-signup-send.routes';

function mailKey(t: any) {
    const previous = process.env.RESEND_API_KEY;
    process.env.RESEND_API_KEY = 'test-only';
    t.after(() => {
        if (previous === undefined) delete process.env.RESEND_API_KEY;
        else process.env.RESEND_API_KEY = previous;
    });
}

void test('registration needs no queue, signing secret or external scheduling requests', async t => {
    t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network access'); });
    const f = reminderFixture();
    assert.equal(await f.service.start(f.input), true);
    const row = f.records.get(f.recordPath);
    assert.equal(row.nextDueAt - row.startedAt, 3600_000);
    assert.deepEqual(f.counts(), { reads: 2, writes: 1, deliveries: 0, queries: 0 });
    await f.service.start(f.input);
    assert.equal(f.records.get(f.recordPath).startedAt, row.startedAt);
    assert.equal(f.counts().writes, 1);
});

void test('signup registers reminders only after its immediate email succeeds', async () => {
    const f = reminderFixture();
    const controller: any = Object.create(AuthSignupSendRoutes.prototype);
    Object.assign(controller, { firebaseAdmin: f.firebase, resendService: f.resend, enforceAuthRateLimit: async () => undefined });
    const result = await controller.sendEmailVerificationCode({ email: f.input.email }, { ip: '127.0.0.1' });
    assert.equal(result.remindersScheduled, true);
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0].reminderNumber, undefined);
});

void test('failed initial mail does not register reminders', async () => {
    const f = reminderFixture();
    f.failSend(true);
    const controller: any = Object.create(AuthSignupSendRoutes.prototype);
    Object.assign(controller, { firebaseAdmin: f.firebase, resendService: f.resend, enforceAuthRateLimit: async () => undefined });
    await assert.rejects(controller.sendEmailVerificationCode({ email: f.input.email }, { ip: '127.0.0.1' }), /Provider unavailable/);
    assert.ok(!f.records.has(f.recordPath));
});

void test('three reminders provide fresh ten-minute codes and completed stages never resend', async t => {
    const f = reminderFixture();
    await f.service.start(f.input);
    for (let stage = 0; stage < 3; stage++) {
        const task = f.task(stage);
        t.mock.method(Date, 'now', () => task.dueAt);
        assert.deepEqual(await f.service.deliver(task), { sent: true });
        const challenge = f.records.get(f.challengePath), email = f.sent.at(-1)!;
        assert.equal(challenge.codeHash, createHash('sha256').update(email.code).digest('hex'));
        assert.equal(challenge.expiresAt.toMillis(), task.dueAt + 10 * 60_000);
        assert.equal(email.reminderNumber, stage + 1);
        const before = f.counts();
        assert.deepEqual(await f.service.deliver(task), { skipped: true });
        assert.equal(f.counts().writes, before.writes);
    }
    const row = f.records.get(f.recordPath);
    assert.equal(row.nextStage, 3);
    assert.equal(row.nextDueAt, row.startedAt + REMINDER_RETENTION_MS);
    assert.equal(f.counts().deliveries, 3);
});

void test('verified users get no reminders even when earlier record cleanup failed', async t => {
    const f = reminderFixture();
    await f.service.start(f.input);
    const task = f.task(0);
    f.verify();
    t.mock.method(Date, 'now', () => task.dueAt);
    assert.deepEqual(await f.service.deliver(task), { skipped: true });
    assert.equal(f.counts().deliveries, 0);
    assert.ok(!f.records.has(f.recordPath));
});

void test('normal verification removes the pending sequence', async t => {
    const f = reminderFixture();
    await f.service.start(f.input);
    const task = f.task(0);
    await f.service.stop(f.input.email);
    t.mock.method(Date, 'now', () => task.dueAt);
    assert.deepEqual(await f.service.deliver(task), { skipped: true });
    assert.equal(f.counts().deliveries, 0);
});

void test('concurrent delivery cannot send a stage twice', async t => {
    const f = reminderFixture();
    await f.service.start(f.input);
    const task = f.task(0);
    t.mock.method(Date, 'now', () => task.dueAt);
    await Promise.allSettled([f.service.deliver(task), f.service.deliver(task)]);
    assert.equal(f.counts().deliveries, 1);
});

void test('provider retries are capped at two and use identical code and idempotency keys', async t => {
    const f = reminderFixture();
    await f.service.start(f.input);
    const task = f.task(0);
    t.mock.method(Date, 'now', () => task.dueAt);
    f.failSend(true);
    await assert.rejects(f.service.deliver(task), /Provider unavailable/);
    assert.equal(f.sent.length, 2);
    assert.deepEqual(f.sent[0], f.sent[1]);
    t.mock.method(Date, 'now', () => task.dueAt + 3600_000);
    assert.deepEqual(await f.service.deliver(task), { skipped: true });
    assert.equal(f.sent.length, 2, 'a crash or failed send never causes an endless retry loop');
});

void test('manually requested active codes are preserved and creation claims postpone delivery', async t => {
    const f = reminderFixture();
    await f.service.start(f.input);
    const task = f.task(0), challenge = f.records.get(f.challengePath);
    t.mock.method(Date, 'now', () => task.dueAt);
    challenge.expiresAt = Timestamp.fromMillis(task.dueAt + 1000);
    assert.deepEqual(await f.service.deliver(task), { skipped: true });
    assert.equal(challenge.codeHash, 'initial-hash');
    const next = f.task(1);
    t.mock.method(Date, 'now', () => next.dueAt);
    challenge.status = 'creating';
    challenge.creationClaimExpiresAt = Timestamp.fromMillis(next.dueAt + 1000);
    assert.deepEqual(await f.service.deliver(next), { skipped: true });
    assert.equal(f.records.get(f.recordPath).nextDueAt, next.dueAt + 3600_000);
    assert.equal(f.counts().deliveries, 0);
});

void test('seven-day cleanup uses an ordinary deletion, without billed TTL', async t => {
    const f = reminderFixture();
    await f.service.start(f.input);
    const task = f.task(0);
    t.mock.method(Date, 'now', () => f.records.get(f.recordPath).startedAt + REMINDER_RETENTION_MS);
    assert.deepEqual(await f.service.deliver(task), { skipped: true });
    assert.ok(!f.records.has(f.recordPath));
    assert.equal(f.counts().deliveries, 0);
});

void test('empty sweeps across two replicas cost only 48 reads and zero writes per full day', async t => {
    mailKey(t);
    const f = reminderFixture();
    assert.equal(REMINDER_CRON, '7 * * * *');
    const a = new SignupReminderWorker(f.firebase, f.resend), b = new SignupReminderWorker(f.firebase, f.resend);
    await Promise.all([a.runOnce(), b.runOnce()]);
    const counts = f.counts();
    assert.deepEqual(counts, { reads: 2, writes: 0, deliveries: 0, queries: 2 });
    await Promise.all([a.runOnce(), b.runOnce()]);
    assert.deepEqual(f.counts(), counts, 'same-hour repeat calls perform zero additional database operations');
    const next = Date.now() + 3600_000;
    t.mock.method(Date, 'now', () => next);
    await Promise.all([a.runOnce(), b.runOnce()]);
    assert.equal(f.counts().queries, 4);
    assert.equal(f.counts().writes, 0);
    for (let hours = 1; hours < 23; hours++) {
        t.mock.method(Date, 'now', () => next + hours * 3600_000);
        await Promise.all([a.runOnce(), b.runOnce()]);
    }
    assert.deepEqual(f.counts(), { reads: 48, writes: 0, deliveries: 0, queries: 48 });
});

void test('daily and hourly caps hold across replicas and backlogged signups', async t => {
    mailKey(t);
    const f = reminderFixture();
    await f.service.start(f.input);
    const source = f.records.get(f.recordPath);
    const dueAt = Date.parse('2026-12-11T10:07:00Z');
    f.records.delete(f.recordPath);
    f.records.delete(f.challengePath);
    for (let index = 0; index < 30; index++) {
        f.records.set(`${REMINDERS_COLLECTION}/${String(index).padStart(64, '0')}`, {
            ...source, registrationId: index.toString(16).padStart(32, '0'), email: `user${index}@example.test`, startedAt: dueAt - 3600_000,
            nextDueAt: dueAt, stages: {},
        });
    }
    const a = new SignupReminderWorker(f.firebase, f.resend), b = new SignupReminderWorker(f.firebase, f.resend);
    t.mock.method(Date, 'now', () => dueAt);
    await Promise.all([a.runOnce(), b.runOnce()]);
    assert.equal(f.sent.length, 10);
    t.mock.method(Date, 'now', () => dueAt + 3600_000);
    await Promise.all([a.runOnce(), b.runOnce()]);
    assert.equal(f.sent.length, 20);
    t.mock.method(Date, 'now', () => dueAt + 7200_000);
    await Promise.all([a.runOnce(), b.runOnce()]);
    assert.equal(f.sent.length, 20);
    assert.equal(f.counts().queries, 4, 'replicas stop querying after observing the exhausted daily budget');
    t.mock.method(Date, 'now', () => dueAt + 24 * 3600_000);
    await Promise.all([a.runOnce(), b.runOnce()]);
    assert.equal(f.sent.length, 30, 'the UTC daily budget resets on the next day');
});

void test('following downtime only the latest due reminder is sent, not a catch-up burst', async t => {
    mailKey(t);
    const f = reminderFixture();
    await f.service.start(f.input);
    const now = f.records.get(f.recordPath).startedAt + 26 * 3600_000;
    t.mock.method(Date, 'now', () => now);
    await new SignupReminderWorker(f.firebase, f.resend).runOnce();
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0].reminderNumber, 2);
});

void test('a nonempty sweep reuses query snapshots and combines lease and budget writes', async t => {
    mailKey(t);
    const f = reminderFixture();
    await f.service.start(f.input);
    const before = f.counts(), task = f.task(0);
    t.mock.method(Date, 'now', () => task.dueAt);
    await new SignupReminderWorker(f.firebase, f.resend).runOnce();
    assert.equal(f.sent.length, 1);
    assert.equal(f.counts().reads - before.reads, 5);
    assert.equal(f.counts().writes - before.writes, 4);
});

void test('a stale query snapshot cannot recreate reminders deleted during verification', async t => {
    const f = reminderFixture();
    await f.service.start(f.input);
    const cached = { ...f.records.get(f.recordPath) }, task = f.task(0);
    await f.service.stop(f.input.email);
    const before = f.counts();
    t.mock.method(Date, 'now', () => task.dueAt);
    assert.deepEqual(await f.service.deliver(task, cached), { skipped: true });
    assert.equal(f.counts().writes, before.writes);
    assert.equal(f.sent.length, 0);
});

void test('cleanup from a stale query snapshot cannot delete a replacement registration', async t => {
    const f = reminderFixture();
    await f.service.start(f.input);
    const cached = { ...f.records.get(f.recordPath) }, task = f.task(0);
    f.records.set(f.recordPath, { ...cached, registrationId: 'replacement', startedAt: cached.startedAt + REMINDER_RETENTION_MS });
    t.mock.method(Date, 'now', () => cached.startedAt + REMINDER_RETENTION_MS);
    assert.deepEqual(await f.service.deliver(task, cached), { skipped: true });
    assert.equal(f.records.get(f.recordPath).registrationId, 'replacement');
});
