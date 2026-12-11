export const REMINDER_HOURS = [1, 24, 72] as const;
export const REMINDERS_COLLECTION = 'email_verification_reminders';
export const REMINDER_BATCH_LIMIT = 10;
export const REMINDER_DAILY_BUDGET = 20;
export const REMINDER_RETENTION_MS = 7 * 24 * 3600_000;
export type ReminderTask = { key: string; registrationId: string; stage: number; dueAt: number };

export function nextReminderAt(startedAt: number, stage: number) {
    return stage < REMINDER_HOURS.length
        ? startedAt + REMINDER_HOURS[stage] * 3600_000
        : startedAt + REMINDER_RETENTION_MS;
}
