import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { FieldPath } from 'firebase-admin/firestore';
import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';
import { CloudenceProOfferEmailService } from './cloudence-pro-offer-email.service';
import { eligibleForProOffer, PRO_OFFER_END, PRO_OFFER_ID } from './cloudence-pro-offer';

@Injectable()
export class CloudenceProOfferWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CloudenceProOfferWorker.name);
  private timer?: ReturnType<typeof setInterval>;
  private busy = false;
  private stopped = false;

  constructor(private readonly firebase: FirebaseAdminService, private readonly email: CloudenceProOfferEmailService) {}

  onModuleInit() {
    if (Date.now() >= PRO_OFFER_END) return;
    this.timer = setInterval(() => void this.tick().catch(() => this.logger.warn('Pro offer worker will retry.')), 60_000);
    this.timer.unref();
    void this.tick().catch(() => this.logger.warn('Pro offer worker will retry.'));
  }

  onModuleDestroy() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
  }

  async tick() {
    if (this.busy || this.stopped
      || !process.env.RESEND_API_KEY?.trim() || Date.now() >= PRO_OFFER_END) return;
    this.busy = true;
    const leaseId = randomUUID();
    try {
      const db = this.firebase.db();
      const stateRef = db.collection('cloudence_maintenance').doc(PRO_OFFER_ID);
      const state = await db.runTransaction(async tx => {
        const current = (await tx.get(stateRef)).data();
        if ((current?.leaseUntil || 0) > Date.now()) return null;
        tx.set(stateRef, { cursor: current?.cursor || '', leaseId, leaseUntil: Date.now() + 180_000 });
        return { cursor: current?.cursor as string | undefined };
      });
      if (!state) return;
      // One equality filter + document ID ordering uses Firestore's automatic indexes.
      let query = db.collection('users').where('metadata.registrationClientId', '==', 'cloudence-mobile')
        .orderBy(FieldPath.documentId()).limit(25);
      if (state.cursor) query = query.startAfter(state.cursor);
      const page = await query.get();
      for (const profile of page.docs) {
        if (this.stopped || Date.now() >= PRO_OFFER_END) break;
        if (!eligibleForProOffer(profile.data())) continue;
        try { await this.email.send(profile.ref); }
        catch { this.logger.warn('Pro offer recipient check failed; retrying on a later sweep.'); }
        // Keep below the default Resend account rate limit, leaving room for other emails.
        await pause(1100);
      }
      await db.runTransaction(async tx => {
        const current = (await tx.get(stateRef)).data();
        if (current?.leaseId === leaseId) tx.set(stateRef, {
          cursor: page.size === 25 ? page.docs.at(-1)!.id : '', leaseId, leaseUntil: 0,
        });
      });
    } finally {
      this.busy = false;
    }
  }
}
