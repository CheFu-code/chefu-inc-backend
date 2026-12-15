import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { FieldValue } from 'firebase-admin/firestore';
import { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';
import { AuthenticatedUser } from '../auth/authenticated-user';
import { CloudenceBillingService } from './cloudence-billing.service';
import { COLLECTION } from './cloudence.constants';
import { CloudenceFileDocument } from './cloudence.types';
import { assertVersionOwner } from './cloudence-versions';
import { CloudenceRetentionService } from './cloudence-retention.service';
import { cleanupShard } from './cloudence-work';

const content = (file: CloudenceFileDocument) => ({ size: file.size, sha256: file.sha256 || '', url: file.url,
  originalSha256: file.originalSha256 || '', originalSize: file.originalSize || 0,
  storageProvider: file.storageProvider || 'cloudinary', storageKey: file.storageKey || '', publicId: file.publicId,
  resourceType: file.resourceType, deliveryType: file.deliveryType || 'authenticated' });

@Injectable()
export class CloudenceVersionsService {
  constructor(private readonly firebase: FirebaseAdminService, private readonly billing: CloudenceBillingService,
    private readonly retention: CloudenceRetentionService) {}
  async list(user: AuthenticatedUser, id: string) {
    const db = this.firebase.db();
    const parent = (await db.collection(COLLECTION).doc(id).get()).data() as CloudenceFileDocument | undefined;
    assertVersionOwner(parent, user.uid);
    const entitled = (await this.billing.getEntitlement(user.uid)).plan === '100gb';
    const refs = (parent.versions || []).slice(0, 5).map(versionId => db.collection(COLLECTION).doc(versionId));
    const versions = refs.length ? await db.getAll(...refs, { fieldMask: ['name', 'size', 'createdAt', 'versionParentId', 'ownerId', 'retained', 'isPurging', 'storageDeletionStatus'] }) : [];
    return { canRestore: entitled, versions: versions.map(doc => ({ ...doc.data(), id: doc.id } as CloudenceFileDocument))
      .filter(file => file.ownerId === user.uid && file.versionParentId === id && file.retained && !file.isPurging && file.storageDeletionStatus !== 'complete')
      .map(file => ({ id: file.id, name: file.name, size: file.size, createdAt: file.createdAt })) };
  }
  async restore(user: AuthenticatedUser, id: string, versionId: string) {
    const db = this.firebase.db();
    await db.runTransaction(async tx => {
      const ref = db.collection(COLLECTION).doc(id), versionRef = db.collection(COLLECTION).doc(versionId);
      const parent = (await tx.get(ref)).data() as CloudenceFileDocument | undefined;
      assertVersionOwner(parent, user.uid);
      const version = (await tx.get(versionRef)).data() as CloudenceFileDocument | undefined;
      if ((await this.billing.getEntitlement(user.uid, tx)).plan !== '100gb') throw new ForbiddenException('Version recovery requires Pro Plus.');
      if (!parent.versions?.includes(versionId) || version?.versionParentId !== id || version.isPurging || version.storageDeletionStatus === 'complete') throw new BadRequestException('This version is unavailable.');
      // Swap the retained and current bytes; both already count toward quota.
      tx.update(ref, { ...content(version), updatedAt: new Date().toISOString() });
      tx.update(versionRef, { ...content(parent), createdAt: parent.updatedAt, updatedAt: new Date().toISOString() });
    });
    return { status: 'success' };
  }
  async remove(user: AuthenticatedUser, id: string, versionId: string) {
    const db = this.firebase.db();
    await db.runTransaction(async tx => {
      const ref = db.collection(COLLECTION).doc(id), versionRef = db.collection(COLLECTION).doc(versionId);
      const parent = (await tx.get(ref)).data() as CloudenceFileDocument | undefined;
      assertVersionOwner(parent, user.uid);
      const version = (await tx.get(versionRef)).data() as CloudenceFileDocument | undefined;
      if (version?.versionParentId !== id || version.ownerId !== user.uid) throw new BadRequestException('Version was not found.');
      tx.update(ref, { versions: (parent.versions || []).filter(value => value !== versionId) });
      tx.update(versionRef, { purgeAfter: new Date().toISOString(), cleanupAfter: new Date().toISOString(), cleanupShard: cleanupShard(user.uid), shareExpiresAt: FieldValue.delete() });
    });
    return this.retention.purge(versionId, user.uid);
  }
}
