import { createHash } from 'node:crypto';
import { Timestamp } from 'firebase-admin/firestore';
import { SignupReminders } from './signup-reminders';
import { REMINDER_HOURS, REMINDERS_COLLECTION, type ReminderTask } from './signup-reminder-policy';
import type { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';
import type { ResendService } from './resend.service';

export function reminderFixture() {
    const email = 'alice@example.test';
    const key = createHash('sha256').update(email).digest('hex');
    const records = new Map<string, any>();
    let reads = 0, writes = 0, deliveries = 0, queries = 0;
    let verified = false, failSend = false;
    const sent: any[] = [];
    const snapshot = (path: string) => {
        reads++;
        const data = records.get(path);
        return { id: path.split('/').at(-1), exists: Boolean(data), data: () => data, get: (field: string) => data?.[field] };
    };
    const ref = (path: string): any => ({
        path, get: async () => snapshot(path),
        delete: async () => { writes++; records.delete(path); },
    });
    const patch = (path: string, changes: Record<string, unknown>) => {
        const data = records.get(path);
        for (const [field, value] of Object.entries(changes)) {
            const parts = field.split('.');
            let target = data;
            for (const part of parts.slice(0, -1)) target = target[part] ||= {};
            target[parts.at(-1)!] = value;
        }
        writes++;
    };
    let transaction = Promise.resolve();
    const db = {
        collection: (name: string) => ({
            doc: (id: string) => ref(`${name}/${id}`),
            where: (field: string, operator: string, value: number) => {
                if (field !== 'nextDueAt' || operator !== '<=') throw new Error('Unexpected query');
                return { orderBy: () => ({ limit: (limit: number) => ({ get: async () => {
                    queries++;
                    const matches = [...records].filter(([path, data]) => path.startsWith(name + '/') && data.nextDueAt <= value)
                        .sort((a, b) => a[1].nextDueAt - b[1].nextDueAt).slice(0, limit);
                    const docs = matches.map(([path]) => snapshot(path));
                    if (!docs.length) reads++;
                    return { docs, empty: docs.length === 0, size: docs.length };
                } }) }) };
            },
        }),
        runTransaction: (fn: any) => {
            const result = transaction.then(async () => {
                const mutations: (() => void)[] = [];
                const output = await fn({
                    get: async (r: any) => snapshot(r.path),
                    create: (r: any, data: any) => mutations.push(() => { writes++; records.set(r.path, data); }),
                    set: (r: any, data: any) => mutations.push(() => { writes++; records.set(r.path, data); }),
                    update: (r: any, data: any) => mutations.push(() => patch(r.path, data)),
                    delete: (r: any) => mutations.push(() => { writes++; records.delete(r.path); }),
                });
                for (const mutation of mutations) mutation();
                return output;
            });
            transaction = result.then(() => undefined, () => undefined);
            return result;
        },
    };
    const firebase = {
        db: () => db,
        auth: () => ({ getUserByEmail: async () => {
            if (verified) return { emailVerified: true, disabled: false };
            throw { code: 'auth/user-not-found' };
        } }),
    } as unknown as FirebaseAdminService;
    const resend = { sendEmailVerification: async (data: any) => {
        deliveries++;
        sent.push(data);
        if (failSend) throw new Error('Provider unavailable');
    } } as unknown as ResendService;
    const service = new SignupReminders(firebase, resend);
    const challengePath = `email_verification_challenges/${key}`;
    const recordPath = `${REMINDERS_COLLECTION}/${key}`;
    records.set(challengePath, {
        codeHash: 'initial-hash', status: 'pending',
        expiresAt: Timestamp.fromMillis(Date.now() + 10 * 60_000),
    });
    const input = { email, userName: 'Alice', appName: 'Cloudence', codeHash: 'initial-hash' };
    const task = (stage: number): ReminderTask => {
        const data = records.get(recordPath);
        return { key, registrationId: data.registrationId, stage, dueAt: data.startedAt + REMINDER_HOURS[stage] * 3600_000 };
    };
    return {
        service, firebase, resend, records, input, task, challengePath, recordPath, sent,
        counts: () => ({ reads, writes, deliveries, queries }),
        verify: () => { verified = true; },
        failSend: (value: boolean) => { failSend = value; },
    };
}
