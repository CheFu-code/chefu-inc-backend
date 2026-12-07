import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';
import { SUBSCRIPTION_TOKEN_COLLECTION } from './cloudence.constants';
import type { CloudenceSubscriptionRecord, GooglePlayProductId } from './google-play-billing.constants';

type Delivery = {
    body: string;
    sentAt?: string;
    leaseId: string;
    leaseUntil: number;
};

const escapeText = (value: string) => value.replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[character]!);

@Injectable()
export class CloudencePlanEmailService {
    private readonly logger = new Logger(CloudencePlanEmailService.name);

    constructor(private readonly firebaseAdmin: FirebaseAdminService) { }

    // Called only after the verified purchase has committed. Email failure must
    // never turn a successful purchase into a failed purchase in the mobile app.
    async send(userId: string, productId: GooglePlayProductId, subscription: CloudenceSubscriptionRecord) {
        if (subscription.status !== 'SUBSCRIPTION_STATE_ACTIVE' || Date.parse(subscription.expiresAt) <= Date.now()) return;
        const templateId = 'subscription-activation';
        const apiKey = process.env.RESEND_API_KEY?.trim();
        if (!apiKey) {
            this.logger.warn('Cloudence plan email skipped: configure RESEND_API_KEY.');
            return;
        }
        const db = this.firebaseAdmin.db();
        const ref = db.collection(SUBSCRIPTION_TOKEN_COLLECTION).doc(subscription.tokenHash);
        const leaseId = randomUUID();
        try {
            const existing = (await ref.get()).data()?.planActivationEmail as Delivery | undefined;
            if (existing?.sentAt || (existing?.leaseUntil || 0) > Date.now()) return;
            const user = await this.firebaseAdmin.auth().getUser(userId);
            if (!user.email || user.disabled) return;
            const plus = productId === 'cloudence_pro_plus_monthly';
            const body = existing?.body || JSON.stringify({
                from: 'Cloudence <notifications@chefu.co.za>',
                to: [user.email],
                subject: `Your Cloudence ${plus ? 'Pro Plus' : 'Pro'} plan is active`,
                template: {
                    id: templateId, variables: {
                        CUSTOMER_NAME: escapeText(user.displayName?.trim().slice(0, 200) || 'there'),
                        PLAN_NAME: plus ? 'Pro Plus' : 'Pro',
                        STORAGE: plus ? '100 GB' : '50 GB',
                        ACCESS_UNTIL: new Intl.DateTimeFormat('en-ZA', {
                            timeZone: 'Africa/Johannesburg', day: 'numeric', month: 'long', year: 'numeric',
                        }).format(new Date(subscription.expiresAt)),
                        YEAR: String(new Date().getUTCFullYear()),
                    }
                },
            });
            const claimed = await db.runTransaction(async transaction => {
                const owner = (await transaction.get(ref)).data();
                const delivery = owner?.planActivationEmail as Delivery | undefined;
                if (owner?.userId !== userId || owner?.replacedBy || delivery?.sentAt || (delivery?.leaseUntil || 0) > Date.now()) return null;
                const next: Delivery = { body: delivery?.body || body, leaseId, leaseUntil: Date.now() + 60_000 };
                transaction.set(ref, { planActivationEmail: next }, { merge: true });
                return next;
            });
            if (!claimed) return;
            const response = await fetch('https://api.resend.com/emails', {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json',
                    'Idempotency-Key': `cloudence-plan-activated/${subscription.tokenHash}`,
                },
                body: claimed.body, signal: AbortSignal.timeout(5000),
            });
            await response.body?.cancel();
            if (!response.ok) throw new Error(`Resend HTTP ${response.status}`);
            await db.runTransaction(async transaction => {
                const delivery = (await transaction.get(ref)).data()?.planActivationEmail as Delivery | undefined;
                if (delivery?.leaseId === leaseId) transaction.set(ref, {
                    planActivationEmail: { ...delivery, sentAt: new Date().toISOString(), leaseUntil: 0 },
                }, { merge: true });
            });
        } catch {
            // Keep the same payload and provider key for a later verify/notification retry.
            this.logger.warn('Cloudence plan activation email failed; a later purchase verification or notification can retry.');
            try {
                await db.runTransaction(async transaction => {
                    const delivery = (await transaction.get(ref)).data()?.planActivationEmail as Delivery | undefined;
                    if (delivery?.leaseId === leaseId && !delivery.sentAt) transaction.set(ref, {
                        planActivationEmail: { ...delivery, leaseUntil: 0 },
                    }, { merge: true });
                });
            } catch { this.logger.warn('Could not release Cloudence email lease; it expires automatically.'); }
        }
    }
}
