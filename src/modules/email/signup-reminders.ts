import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { Timestamp } from 'firebase-admin/firestore';
import type { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';
import type { ResendService } from './resend.service';
import { nextReminderAt, REMINDERS_COLLECTION, REMINDER_RETENTION_MS, type ReminderTask } from './signup-reminder-policy';

type Stage = { codeExpiresAt: number; sent?: boolean; skipped?: boolean };
export type SignupReminderRecord = {
    registrationId: string; startedAt: number; email: string; userName: string;
    appName: string; nextStage: number; nextDueAt: number; stages: Record<string, Stage>;
};
const logger = new Logger('SignupReminders');
const emailKey = (email: string) => createHash('sha256').update(email).digest('hex');
const millis = (value: unknown) => value instanceof Timestamp ? value.toMillis() : value instanceof Date ? value.getTime() : 0;

export class SignupReminders {
    constructor(private readonly firebase: FirebaseAdminService, private readonly resend: ResendService) {}

    async start(data: { email: string; userName?: string; appName: string; codeHash: string }) {
        const key = emailKey(data.email);
        const db = this.firebase.db();
        const ref = db.collection(REMINDERS_COLLECTION).doc(key);
        const challengeRef = db.collection('email_verification_challenges').doc(key);
        return db.runTransaction(async tx => {
            const [snapshot, challenge] = await Promise.all([tx.get(ref), tx.get(challengeRef)]);
            if (!challenge.exists || challenge.get('status') !== 'pending' || challenge.get('codeHash') !== data.codeHash) return false;
            if (snapshot.exists) {
                // Upgrade an earlier reminder record without restarting its schedule.
                const existing = snapshot.data() as SignupReminderRecord;
                if (!Number.isFinite(existing.nextDueAt)) {
                    let nextStage = 0;
                    while (nextStage < 3 && (existing.stages[nextStage]?.sent || existing.stages[nextStage]?.skipped)) nextStage++;
                    tx.update(ref, { nextStage, nextDueAt: nextReminderAt(existing.startedAt, nextStage) });
                }
                return true;
            }
            const startedAt = Date.now();
            tx.create(ref, {
                registrationId: randomBytes(16).toString('hex'), startedAt,
                email: data.email, userName: data.userName || '', appName: data.appName,
                nextStage: 0, nextDueAt: nextReminderAt(startedAt, 0), stages: {},
            });
            return true;
        });
    }

    async stop(email: string) {
        await this.firebase.db().collection(REMINDERS_COLLECTION).doc(emailKey(email)).delete();
    }

    private advance(data: SignupReminderRecord, stage: number) {
        return { nextStage: stage + 1, nextDueAt: nextReminderAt(data.startedAt, stage + 1) };
    }

    async deliver(task: ReminderTask, cachedRecord?: SignupReminderRecord) {
        const now = Date.now();
        const db = this.firebase.db();
        const ref = db.collection(REMINDERS_COLLECTION).doc(task.key);
        // The claim transaction below rechecks live state before any code or email is issued.
        const record = cachedRecord ?? (await ref.get()).data() as SignupReminderRecord | undefined;
        if (!record || record.registrationId !== task.registrationId ||
            task.dueAt !== nextReminderAt(record.startedAt, task.stage)) return { skipped: true };
        if (now >= record.startedAt + REMINDER_RETENTION_MS) {
            // A cached query result must not delete a newer registration.
            await db.runTransaction(async tx => {
                const current = (await tx.get(ref)).data() as SignupReminderRecord | undefined;
                if (current?.registrationId === task.registrationId && now >= current.startedAt + REMINDER_RETENTION_MS) tx.delete(ref);
            });
            return { skipped: true };
        }
        if (task.stage > 2 || task.stage < record.nextStage || record.stages[task.stage]?.sent || record.stages[task.stage]?.skipped) return { skipped: true };
        if (now < task.dueAt) throw new ServiceUnavailableException('Reminder is not due yet.');
        try {
            const user = await this.firebase.auth().getUserByEmail(record.email);
            if (user.emailVerified || user.disabled) {
                await this.stop(record.email);
                return { skipped: true };
            }
        } catch (error) {
            if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'auth/user-not-found') throw error;
        }
        const challengeRef = db.collection('email_verification_challenges').doc(task.key);
        const code = String(randomInt(100000, 1000000));
        const codeHash = createHash('sha256').update(code).digest('hex');
        const claim = await db.runTransaction(async tx => {
            const [current, challenge] = await Promise.all([tx.get(ref), tx.get(challengeRef)]);
            const data = current.data() as SignupReminderRecord | undefined;
            if (!data || data.registrationId !== task.registrationId || task.stage < data.nextStage) return null;
            const stage = data.stages[task.stage];
            if (stage?.sent || stage?.skipped) return null;
            if (stage && stage.codeExpiresAt > now) throw new ServiceUnavailableException('Reminder delivery in progress.');
            if (challenge.get('status') === 'creating' && millis(challenge.get('creationClaimExpiresAt')) > now) {
                tx.update(ref, { nextDueAt: now + 3600_000 });
                return null;
            }
            // Never invalidate a code the user has just requested. After a crash,
            // skip an uncertain expired delivery rather than send a duplicate.
            if (stage || millis(challenge.get('expiresAt')) > now) {
                tx.update(ref, { ...this.advance(data, task.stage), [`stages.${task.stage}`]: { codeExpiresAt: 0, skipped: true } });
                return null;
            }
            const codeExpiresAt = now + 10 * 60_000;
            tx.update(ref, { nextDueAt: now + 3600_000, [`stages.${task.stage}`]: { codeExpiresAt } });
            tx.set(challengeRef, {
                email: data.email, userName: data.userName || null, appName: data.appName,
                codeHash, expiresAt: Timestamp.fromMillis(codeExpiresAt), lastSentAt: Timestamp.fromMillis(now),
                attempts: 0, status: 'pending',
            });
            return data;
        });
        if (!claim) return { skipped: true };
        const payload = {
            email: claim.email, userName: claim.userName, appName: claim.appName, code,
            expiresIn: '10 minutes', reminderNumber: (task.stage + 1) as 1 | 2 | 3,
            idempotencyKey: `signup-reminder/${task.registrationId}/${task.stage}`,
        };
        try { await this.resend.sendEmailVerification(payload); }
        catch { await this.resend.sendEmailVerification(payload); } // One bounded provider retry; no extra Firestore writes.
        await db.runTransaction(async tx => {
            const current = (await tx.get(ref)).data() as SignupReminderRecord | undefined;
            if (current?.registrationId !== task.registrationId) return;
            tx.update(ref, { ...this.advance(current, task.stage), [`stages.${task.stage}.sent`]: true });
        });
        return { sent: true };
    }
}

export async function startSignupReminders(firebase: FirebaseAdminService, resend: ResendService, data: {
    email: string; userName?: string; appName: string; codeHash: string;
}) {
    try { return await new SignupReminders(firebase, resend).start(data); }
    catch (error) {
        logger.error(JSON.stringify({ event: 'signup_reminder_scheduling_failed', emailHash: emailKey(data.email),
            reason: error instanceof Error ? error.message : 'unknown' }));
        return false;
    }
}

export async function stopSignupReminders(firebase: FirebaseAdminService, resend: ResendService, email: string) {
    try { await new SignupReminders(firebase, resend).stop(email); }
    catch {
        logger.error(JSON.stringify({ event: 'signup_reminder_cleanup_failed', emailHash: emailKey(email) }));
    }
}
