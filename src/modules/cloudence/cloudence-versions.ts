import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { Firestore, Transaction } from 'firebase-admin/firestore';
import { randomUUID } from 'node:crypto';
import { COLLECTION } from './cloudence.constants';
import type { CloudenceFileDocument } from './cloudence.types';
import { cleanupShard } from './cloudence-work';

export function assertVersionOwner(file: CloudenceFileDocument | undefined, uid: string): asserts file is CloudenceFileDocument {
  if (!file || file.isDeleted || file.versionParentId || file.isPurging) throw new NotFoundException('File was not found.');
  if (file.ownerId !== uid) throw new ForbiddenException('Only the owner can manage versions.');
}
export async function writeVersion(db: Firestore, tx: Transaction, uid: string, next: CloudenceFileDocument) {
  const ref = db.collection(COLLECTION).doc(next.id);
  const current = (await tx.get(ref)).data() as CloudenceFileDocument | undefined;
  assertVersionOwner(current, uid);
  if (current.extension !== next.extension || current.type !== next.type) throw new BadRequestException('Choose a file with the same format as the original.');
  const historyId = `version_${randomUUID()}`;
  const versions = [historyId, ...(current.versions || [])];
  const evicted = versions.slice(5);
  const expired = await Promise.all(evicted.map(id => tx.get(db.collection(COLLECTION).doc(id))));
  tx.set(db.collection(COLLECTION).doc(historyId), { ...current, id: historyId, versionParentId: next.id,
    versions: [], users: [], shareExpiresAtByUser: {}, isDeleted: true, retained: true, retentionKind: 'version',
    storageDeletionStatus: 'pending', createdAt: current.updatedAt });
  evicted.forEach((id, index) => {
    if (expired[index].data()?.versionParentId === next.id) tx.update(db.collection(COLLECTION).doc(id), {
      purgeAfter: new Date().toISOString(), cleanupAfter: new Date().toISOString(), cleanupShard: cleanupShard(uid) });
  });
  const saved = { ...current, ...next, name: current.name, createdAt: current.createdAt,
    users: current.users, shareExpiresAtByUser: current.shareExpiresAtByUser || {}, versions: versions.slice(0, 5) };
  tx.set(ref, saved);
  return saved;
}
