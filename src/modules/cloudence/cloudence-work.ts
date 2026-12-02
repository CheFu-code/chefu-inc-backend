import { createHash } from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';

export const CLEANUP_SHARDS = 32;
export function cleanupShard(ownerId: string) {
  return createHash('sha256').update(ownerId).digest().readUInt32BE(0) % CLEANUP_SHARDS;
}
/** A fixed set of scheduler leases; expiry recovers work after an instance dies. */
export async function claimMaintenance(db: Firestore, name: string, durationMs: number) {
  const ref = db.collection('cloudence_maintenance').doc(name);
  return db.runTransaction(async tx => {
    const current = (await tx.get(ref)).data();
    if (Number(current?.leaseUntil) > Date.now()) return false;
    tx.set(ref, { ...current, leaseUntil: Date.now() + durationMs });
    return true;
  });
}
export async function mapConcurrent<T>(items: readonly T[], concurrency: number, run: (item: T) => Promise<void>) {
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (index < items.length) await run(items[index++]);
  }));
}
