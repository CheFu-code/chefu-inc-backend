import { createHash } from 'node:crypto';
import type { CloudenceFileDocument } from './cloudence.types';

export const RETENTION_POLL_MS = 5 * 60_000;
export const RETENTION_LEGACY_MS = 60 * 60_000;
export const RETENTION_BATCH = 100;
export const RETENTION_LEGACY_BATCH = 50;

export const CLEANUP_SHARDS = 32;
export function cleanupShard(ownerId: string) {
  return createHash('sha256').update(ownerId).digest().readUInt32BE(0) % CLEANUP_SHARDS;
}
// Called inside the per-file transaction as well as after discovery. The retry
// schedule and the recovery deadline are independent and both must be respected.
export function isRetentionDue(file: CloudenceFileDocument, now = Date.now()) {
  const scheduled = file.cleanupAfter ?? file.purgeAfter;
  return file.isDeleted && file.storageDeletionStatus !== 'complete'
    && typeof scheduled === 'string' && Date.parse(scheduled) <= now
    && (!file.purgeAfter || Date.parse(file.purgeAfter) <= now);
}
export async function mapConcurrent<T>(items: readonly T[], concurrency: number, run: (item: T) => Promise<void>) {
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (index < items.length) await run(items[index++]);
  }));
}
