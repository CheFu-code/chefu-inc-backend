import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';

export const STORAGE_EMAIL_COLLECTION = 'cloudence_storage_email_alerts';
export const STORAGE_EMAIL_COOLDOWN_MS = 7 * 24 * 60 * 60_000;
type Delivery = { id: string; body: string; sentAt?: string; leaseId: string; leaseUntil: number };

const escapeText = (value: string) => value.replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[character]!);

function storageLabel(bytes: number) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const index = Math.min(Math.floor(Math.log(Math.max(1, bytes)) / Math.log(1024)), units.length - 1);
  return `${Number((bytes / 1024 ** index).toFixed(2))} ${units[index]}`;
}

@Injectable()
export class CloudenceStorageEmailService {
  private readonly logger = new Logger(CloudenceStorageEmailService.name);
  private readonly pending = new Map<string, Promise<void>>();
  private readonly checkedUntil = new Map<string, number>();

  constructor(private readonly firebase: FirebaseAdminService) {}

  /** Best effort: notifications never fail an upload or storage request. */
  send(userId: string, used: number, total: number): Promise<void> {
    if (!Number.isFinite(used) || !Number.isFinite(total) || total <= 0 || used / total < 0.8) return Promise.resolve();
    const running = this.pending.get(userId);
    if (running) return running;
    if ((this.checkedUntil.get(userId) || 0) > Date.now()) return Promise.resolve();
    const apiKey = process.env.RESEND_API_KEY?.trim();
    if (!apiKey) return Promise.resolve();
    if (this.checkedUntil.size >= 5000) this.checkedUntil.delete(this.checkedUntil.keys().next().value!);
    this.checkedUntil.set(userId, Date.now() + 60_000);
    const request = this.deliver(userId, used, total, apiKey).finally(() => this.pending.delete(userId));
    this.pending.set(userId, request);
    return request;
  }

  private async deliver(userId: string, used: number, total: number, apiKey: string) {
    const leaseId = randomUUID();
    try {
      const db = this.firebase.db();
      const ref = db.collection(STORAGE_EMAIL_COLLECTION).doc(userId);
      const existing = (await ref.get()).data() as Delivery | undefined;
      if (existing && (existing.leaseUntil > Date.now() || this.recentlySent(existing))) return;
      const preferences = (await db.collection('cloudence_notification_preferences').doc(userId).get()).data();
      if (preferences?.quotaAlertsEnabled === false) return;
      const user = await this.firebase.auth().getUser(userId);
      if (!user.email || user.disabled) return;
      const body = JSON.stringify({
        from: 'Cloudence <notifications@chefu.co.za>',
        to: [user.email],
        subject: 'Your Cloudence storage is almost full',
        template: {
          id: 'storage-limit-warning',
          variables: {
            CUSTOMER_NAME: escapeText(user.displayName?.trim().slice(0, 200) || 'there'),
            USED_PERCENT: String(Math.floor((used / total) * 100)),
            USED_STORAGE: storageLabel(used),
            TOTAL_STORAGE: storageLabel(total),
            YEAR: String(new Date().getUTCFullYear()),
          },
        },
      });
      const claimed = await db.runTransaction(async transaction => {
        const current = (await transaction.get(ref)).data() as Delivery | undefined;
        if (current && (current.leaseUntil > Date.now() || this.recentlySent(current))) return null;
        // Keep failed requests identical so an ambiguous provider response can be retried safely.
        // Rebuild if the account email changed so a retry cannot go to a former address.
        const retry = current && !current.sentAt && JSON.parse(current.body).to?.[0] === user.email;
        const next: Delivery = {
          id: retry ? current.id : randomUUID(), body: retry ? current.body : body,
          leaseId, leaseUntil: Date.now() + 60_000,
        };
        transaction.set(ref, next);
        return next;
      });
      if (!claimed) return;
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json',
          'Idempotency-Key': `cloudence-storage-warning/${claimed.id}`,
        },
        body: claimed.body,
        signal: AbortSignal.timeout(5000),
      });
      await response.body?.cancel();
      if (!response.ok) throw new Error(`Resend HTTP ${response.status}`);
      await db.runTransaction(async transaction => {
        const current = (await transaction.get(ref)).data() as Delivery | undefined;
        if (current?.leaseId === leaseId) transaction.set(ref, {
          ...current, sentAt: new Date().toISOString(), leaseUntil: 0,
        });
      });
    } catch {
      this.checkedUntil.delete(userId);
      this.logger.warn('Cloudence storage email failed; a later upload or usage request can retry.');
      try {
        const db = this.firebase.db();
        const ref = db.collection(STORAGE_EMAIL_COLLECTION).doc(userId);
        await db.runTransaction(async transaction => {
          const current = (await transaction.get(ref)).data() as Delivery | undefined;
          if (current?.leaseId === leaseId && !current.sentAt) transaction.set(ref, { ...current, leaseUntil: 0 });
        });
      } catch { this.logger.warn('Storage email lease could not be released; it expires automatically.'); }
    }
  }

  private recentlySent(delivery: Delivery) {
    return Boolean(delivery.sentAt && Date.parse(delivery.sentAt) > Date.now() - STORAGE_EMAIL_COOLDOWN_MS);
  }
}
