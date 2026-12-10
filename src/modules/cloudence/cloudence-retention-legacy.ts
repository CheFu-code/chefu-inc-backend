import { FieldPath } from 'firebase-admin/firestore';
import type { Firestore } from 'firebase-admin/firestore';
import { COLLECTION } from './cloudence.constants';
import { RETENTION_LEGACY_BATCH } from './cloudence-work';

// Hourly compatibility pass for old records without cleanupAfter. Firestore
// cannot query a missing field, so page over expired purgeAfter records, including
// modern retry records. Never reset their retry schedule or process them here.
export async function legacyRetentionPage(db: Firestore) {
  const ref = db.collection('cloudence_maintenance').doc('retention-legacy');
  const checkpoint = (await ref.get()).data();
  let query = db.collection(COLLECTION).where('isDeleted', '==', true)
    .where('purgeAfter', '<=', new Date(Date.now()).toISOString())
    .orderBy('purgeAfter').orderBy(FieldPath.documentId()).select('cleanupAfter', 'purgeAfter');
  if (checkpoint?.cursorDate && checkpoint?.cursorId) query = query.startAfter(checkpoint.cursorDate, checkpoint.cursorId);
  const page = await query.limit(RETENTION_LEGACY_BATCH).get();
  const last = page.size === RETENTION_LEGACY_BATCH ? page.docs.at(-1) : undefined;
  const cursorDate = last?.data().purgeAfter ?? null, cursorId = last?.id ?? null;
  if (cursorDate !== (checkpoint?.cursorDate ?? null) || cursorId !== (checkpoint?.cursorId ?? null)) {
    // A changed checkpoint is written once, without acquiring a scheduler lease.
    // Concurrent replicas may repeat a page, but cannot regress its generation.
    await db.runTransaction(async tx => {
      const current = (await tx.get(ref)).data();
      if ((current?.generation ?? 0) !== (checkpoint?.generation ?? 0)
        || (current?.cursorDate ?? null) !== (checkpoint?.cursorDate ?? null)
        || (current?.cursorId ?? null) !== (checkpoint?.cursorId ?? null)) return;
      tx.set(ref, { ...current, cursorDate, cursorId, generation: (current?.generation ?? 0) + 1 });
    });
  }
  // Advancing before processing is safe: a failed/crashed page is rediscovered
  // on wraparound, while every actual purge transaction rechecks eligibility.
  return page.docs.filter(doc => doc.data().cleanupAfter === undefined).map(doc => doc.id);
}
