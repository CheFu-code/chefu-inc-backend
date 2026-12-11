import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import cron, { type ScheduledTask } from 'node-cron';
import { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';
import { ResendService } from './resend.service';
import { SignupReminders, type SignupReminderRecord } from './signup-reminders';
import { nextReminderAt, REMINDER_BATCH_LIMIT, REMINDER_DAILY_BUDGET, REMINDERS_COLLECTION } from './signup-reminder-policy';

export const REMINDER_CRON = '7 * * * *';
const LOCK_COLLECTION = 'email_reminder_worker';
type WorkerState = { hour?: number; day?: string; used?: number; leaseUntil?: number };

@Injectable()
export class SignupReminderWorker implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(SignupReminderWorker.name);
    private task?: ScheduledTask;
    private attemptedHour = -1;
    private dailyBudgetResetAt = 0;
    constructor(
        @Inject(FirebaseAdminService) private readonly firebase: FirebaseAdminService,
        @Inject(ResendService) private readonly resend: ResendService,
    ) {}

    onModuleInit() {
        // Scheduling the callback performs no database work. Do not run on startup.
        this.task = cron.schedule(REMINDER_CRON, async () => { await this.runOnce(); }, {
            timezone: 'UTC', noOverlap: true,
        });
    }

    async onModuleDestroy() { await this.task?.destroy(); }

    async runOnce() {
        const now = Date.now(), hour = Math.floor(now / 3600_000);
        if (!process.env.RESEND_API_KEY?.trim() || this.attemptedHour === hour || now < this.dailyBudgetResetAt) return;
        this.attemptedHour = hour;
        try {
            const db = this.firebase.db();
            // Empty sweeps need only this query: no lock reads and no writes.
            const due = await db.collection(REMINDERS_COLLECTION)
                .where('nextDueAt', '<=', now).orderBy('nextDueAt').limit(REMINDER_BATCH_LIMIT).get();
            if (due.empty) return;
            const lock = db.collection(LOCK_COLLECTION).doc('signup-verification');
            const day = new Date(now).toISOString().slice(0, 10);
            // Claim the hourly lease and reserve the daily budget in one transaction.
            const reservation = await db.runTransaction(async tx => {
                const state = (await tx.get(lock)).data() as WorkerState | undefined;
                const used = state?.day === day ? state.used || 0 : 0;
                const exhausted = used >= REMINDER_DAILY_BUDGET;
                if (state?.hour === hour || (state?.leaseUntil || 0) > now || exhausted) return { count: 0, exhausted };
                const count = Math.min(due.size, REMINDER_DAILY_BUDGET - used);
                tx.set(lock, { hour, day, used: used + count, leaseUntil: now + 55 * 60_000 });
                return { count, exhausted: used + count >= REMINDER_DAILY_BUDGET };
            });
            // Once observed exhausted, avoid queries until the next UTC day.
            if (reservation.exhausted) this.dailyBudgetResetAt = Date.parse(`${day}T00:00:00Z`) + 86400_000;
            if (!reservation.count) return;
            const service = new SignupReminders(this.firebase, this.resend);
            for (const document of due.docs.slice(0, reservation.count)) {
                const record = document.data() as SignupReminderRecord;
                // Following downtime, send only the most recent due stage, rather than a burst.
                let stage = record.nextStage;
                while (stage < 2 && nextReminderAt(record.startedAt, stage + 1) <= now) stage++;
                try {
                    await service.deliver({ key: document.id, registrationId: record.registrationId,
                        stage, dueAt: nextReminderAt(record.startedAt, stage) }, record);
                } catch (error) {
                    this.logger.warn(JSON.stringify({ event: 'signup_reminder_delivery_failed',
                        signupKey: document.id, stage,
                        reason: error instanceof Error ? error.message : 'unknown' }));
                }
            }
        } catch (error) {
            this.logger.error(JSON.stringify({ event: 'signup_reminder_sweep_failed',
                reason: error instanceof Error ? error.message : 'unknown' }));
        }
    }
}
