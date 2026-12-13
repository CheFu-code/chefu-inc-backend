import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { DocumentReference } from 'firebase-admin/firestore';
import { FieldValue } from 'firebase-admin/firestore';
import cron, { type ScheduledTask } from 'node-cron';
import { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';
import { normalizeNotificationPreferences } from './notification-preferences';
import { RESEND_SYNC_COLLECTION, RESEND_SYNC_LEASE_MS } from './resend-topics';
import { ResendTopicsClient } from './resend-topics-client';

@Injectable()
export class ResendTopicsWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ResendTopicsWorker.name);
  private task?: ScheduledTask;
  private running = false;

  constructor(
    @Inject(FirebaseAdminService) private readonly firebase: FirebaseAdminService,
    @Inject(ResendTopicsClient) private readonly client: ResendTopicsClient,
  ) {}

  onModuleInit() { this.task = cron.schedule('* * * * *', () => void this.sweep()); }
  onModuleDestroy() { void this.task?.stop(); }

  async sweep() {
    if (this.running || !process.env.RESEND_API_KEY?.trim()) return;
    this.running = true;
    try {
      const due = await this.firebase.db().collection(RESEND_SYNC_COLLECTION)
        .where('nextDueAt', '<=', Date.now()).orderBy('nextDueAt').limit(10).get();
      for (const document of due.docs) await this.deliver(document.ref);
    } catch (error) {
      this.logger.warn(error instanceof Error ? error.message : 'Resend subscription sweep failed.');
    } finally { this.running = false; }
  }

  async deliver(ref: DocumentReference) {
    const db = this.firebase.db();
    const token = randomUUID();
    const job = await db.runTransaction(async transaction => {
      const current = (await transaction.get(ref)).data();
      if (!current?.pending || current.leaseUntil > Date.now()) return null;
      transaction.set(ref, { leaseToken: token, leaseUntil: Date.now() + RESEND_SYNC_LEASE_MS,
        nextDueAt: Date.now() + RESEND_SYNC_LEASE_MS }, { merge: true });
      return current;
    });
    if (!job) return;
    let failed = false;
    try {
      const user = await db.collection('users').doc(job.email).get();
      if (user.exists) await this.client.sync(job.email,
        normalizeNotificationPreferences(user.data()?.emailPreferences), job.patch);
    } catch (error) {
      failed = true;
      this.logger.warn(error instanceof Error ? error.message : 'Resend subscription sync failed.');
    }
    await db.runTransaction(async transaction => {
      const current = (await transaction.get(ref)).data();
      if (current?.leaseToken !== token) return;
      const superseded = current.revision !== job.revision;
      transaction.set(ref, {
        leaseUntil: 0, leaseToken: FieldValue.delete(),
        pending: failed || superseded,
        nextDueAt: superseded ? Date.now() : failed ? Date.now() + 60_000 : FieldValue.delete(),
      }, { merge: true });
    });
  }
}
