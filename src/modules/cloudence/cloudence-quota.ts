import type { Firestore, Transaction } from 'firebase-admin/firestore';
import { COLLECTION, QUOTA_COLLECTION } from './cloudence.constants';
import type { CloudenceFileDocument, CloudenceFileType } from './cloudence.types';

export type StorageQuota = Record<CloudenceFileType, { size: number; latestDate: string }> & { used: number };
const TYPES: CloudenceFileType[] = ['image', 'document', 'video', 'audio', 'other'];
export function countsTowardQuota(file: CloudenceFileDocument) {
  return !file.isDeleted || (!!file.retained && file.storageDeletionStatus !== 'complete');
}
export async function readCloudenceQuota(db: Firestore, transaction: Transaction, uid: string): Promise<StorageQuota> {
  const data = (await transaction.get(db.collection(QUOTA_COLLECTION).doc(uid))).data();
  if (data && Number.isFinite(data.used) && data.used >= 0 && TYPES.every(type => Number.isFinite(data[type]?.size) && data[type].size >= 0)) {
    return { used: data.used, ...Object.fromEntries(TYPES.map(type => [type, { size: data[type].size, latestDate: String(data[type].latestDate || '') }])) } as StorageQuota;
  }
  const quota = { used: 0, ...Object.fromEntries(TYPES.map(type => [type, { size: 0, latestDate: '' }])) } as StorageQuota;
  const files = await transaction.get(db.collection(COLLECTION).where('ownerId', '==', uid));
  for (const snapshot of files.docs) {
    const file = snapshot.data() as CloudenceFileDocument;
    if (!countsTowardQuota(file)) continue;
    const type = TYPES.includes(file.type) ? file.type : 'other';
    const size = Math.max(0, Number(file.size) || 0);
    quota.used += size; quota[type].size += size;
    if (file.updatedAt > quota[type].latestDate) quota[type].latestDate = file.updatedAt;
  }
  return quota;
}
