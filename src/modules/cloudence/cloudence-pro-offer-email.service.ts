import { Injectable, Logger } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import type { DocumentReference } from 'firebase-admin/firestore';
import { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';
import { CloudenceBillingService } from './cloudence-billing.service';
import { eligibleForProOffer, PRO_OFFER_DELIVERIES, PRO_OFFER_END, PRO_OFFER_ID, proOfferPayload } from './cloudence-pro-offer';

type Delivery = {
  body: string; firstAttemptAt: number; leaseId: string; leaseUntil: number; sentAt?: string;
};

@Injectable()
export class CloudenceProOfferEmailService {
  private readonly logger = new Logger(CloudenceProOfferEmailService.name);

  constructor(private readonly firebase: FirebaseAdminService, private readonly billing: CloudenceBillingService) {}

  async send(profileRef: DocumentReference) {
    const apiKey = process.env.RESEND_API_KEY?.trim();
    if (!apiKey || Date.now() >= PRO_OFFER_END) return;
    const profile = (await profileRef.get()).data();
    if (!eligibleForProOffer(profile)) return;
    const user = await this.firebase.auth().getUser(profile!.uid);
    if (!user.email || user.email.toLowerCase() !== profileRef.id || !user.emailVerified || user.disabled) return;
    const entitlement = await this.billing.getEntitlement(user.uid);
    if (entitlement.plan !== 'free') return;
    const db = this.firebase.db();
    const id = createHash('sha256').update(`${PRO_OFFER_ID}/${user.uid}`).digest('hex');
    const ref = db.collection(PRO_OFFER_DELIVERIES).doc(id);
    const leaseId = randomUUID();
    const body = JSON.stringify(proOfferPayload(user.email, user.displayName));
    try {
      const claimed = await db.runTransaction(async tx => {
        const [latestProfile, snapshot] = await Promise.all([tx.get(profileRef), tx.get(ref)]);
        const current = snapshot.data() as Delivery | undefined;
        if (!eligibleForProOffer(latestProfile.data()) || current?.sentAt || (current?.leaseUntil || 0) > Date.now()) return null;
        // Stop ambiguous retries before Resend's 24-hour idempotency window expires.
        if (current && Date.now() - current.firstAttemptAt >= 23 * 60 * 60_000) return null;
        // Never retry to an address which no longer belongs to the account.
        if (current && JSON.parse(current.body).to[0] !== user.email) return null;
        const next: Delivery = {
          body: current?.body || body, firstAttemptAt: current?.firstAttemptAt || Date.now(),
          leaseId, leaseUntil: Date.now() + 60_000,
        };
        tx.set(ref, next);
        return next;
      });
      if (!claimed || Date.now() >= PRO_OFFER_END) return;
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json',
          'Idempotency-Key': `${PRO_OFFER_ID}/${id}`,
        },
        body: claimed.body, signal: AbortSignal.timeout(5000),
      });
      await response.body?.cancel();
      if (!response.ok) throw new Error(`Resend HTTP ${response.status}`);
      await db.runTransaction(async tx => {
        const current = (await tx.get(ref)).data() as Delivery | undefined;
        if (current?.leaseId === leaseId) tx.set(ref, { ...current, sentAt: new Date().toISOString(), leaseUntil: 0 });
      });
    } catch {
      this.logger.warn('Cloudence Pro offer email failed; the worker will retry within the deduplication window.');
      await db.runTransaction(async tx => {
        const current = (await tx.get(ref)).data() as Delivery | undefined;
        if (current?.leaseId === leaseId && !current.sentAt) tx.set(ref, { ...current, leaseUntil: 0 });
      }).catch(() => this.logger.warn('Pro offer email lease will expire automatically.'));
    }
  }
}
