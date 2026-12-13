import { createHash, randomUUID } from 'node:crypto';
import type { Firestore, Transaction } from 'firebase-admin/firestore';
import type { NotificationPreferences } from './notification-preferences';

export const resendTopicIds = {
  newsletters: '09ae7646-e144-444b-94af-0627f0d74799',
  companyNews: 'f5423ddc-73ad-4887-b57c-24f78da032da',
  promotions: 'f55e745f-85ce-425e-98cd-a6230edb093c',
  general: '71d68d58-6707-4201-aee4-becd3a2fb3a0',
} as const;

export type ResendTopicKey = keyof typeof resendTopicIds;
export const resendTopicKeys = Object.keys(resendTopicIds) as ResendTopicKey[];
export const RESEND_SYNC_COLLECTION = 'resend_topic_sync';
export const RESEND_SYNC_LEASE_MS = 120_000;

export function topicSubscriptions(preferences: Partial<NotificationPreferences>) {
  return resendTopicKeys.filter(key => typeof preferences[key] === 'boolean').map(key => ({
    id: resendTopicIds[key],
    subscription: preferences[key] ? 'opt_in' : 'opt_out',
  }));
}

export function topicSyncRef(db: Firestore, email: string) {
  return db.collection(RESEND_SYNC_COLLECTION).doc(createHash('sha256').update(email).digest('hex'));
}

export function enqueueTopicSync(transaction: Transaction, db: Firestore, email: string,
  patch: Partial<NotificationPreferences>, previous?: { pending?: boolean; patch?: Partial<NotificationPreferences> }) {
  const combined = { ...(previous?.pending ? previous.patch : {}), ...patch };
  const topicPatch = Object.fromEntries(resendTopicKeys.filter(key => typeof combined[key] === 'boolean')
    .map(key => [key, combined[key]]));
  transaction.set(topicSyncRef(db, email), {
    email, revision: randomUUID(), pending: true, nextDueAt: Date.now(),
    patch: topicPatch,
  }, { mergeFields: ['email', 'revision', 'pending', 'nextDueAt', 'patch'] });
}
