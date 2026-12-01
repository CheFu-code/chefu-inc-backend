import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { FieldValue } from 'firebase-admin/firestore';
import { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';
import { AuthenticatedUser } from '../auth/authenticated-user';
import { CloudenceBillingService } from './cloudence-billing.service';
import { CloudflareR2StorageService } from '../../common/cloudflare-r2-storage.service';
import { CloudinaryStorageService } from '../../common/cloudinary-storage.service';
import { COLLECTION, QUOTA_COLLECTION } from './cloudence.constants';
import { CloudenceFileDocument } from './cloudence.types';
import { planFeatures } from './cloudence-features';
import { readCloudenceQuota } from './cloudence-quota';

@Injectable()
export class CloudenceRetentionService implements OnModuleInit, OnModuleDestroy {
  private timer?: ReturnType<typeof setInterval>;
  private busy = false;
  private readonly logger = new Logger(CloudenceRetentionService.name);
  constructor(private readonly firebase: FirebaseAdminService, private readonly billing: CloudenceBillingService,
    private readonly r2: CloudflareR2StorageService, private readonly cloudinary: CloudinaryStorageService) {}
  onModuleInit() {
    this.timer = setInterval(() => void this.cleanup().catch(() => this.logger.warn('Retention cleanup will retry.')), 15 * 60_000);
    this.timer.unref();
    void this.cleanup().catch(() => this.logger.warn('Retention cleanup will retry.'));
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }
  private owner(file: CloudenceFileDocument | undefined, uid: string): asserts file is CloudenceFileDocument {
    if (!file) throw new NotFoundException('File was not found.');
    if (file.ownerId !== uid) throw new ForbiddenException('Only the owner can manage this file.');
  }
  async trash(user: AuthenticatedUser, id: string) {
    const db = this.firebase.db(), ref = db.collection(COLLECTION).doc(id);
    const recoveryDays = await db.runTransaction(async tx => {
      const file = (await tx.get(ref)).data() as CloudenceFileDocument | undefined;
      this.owner(file, user.uid);
      if (file.versionParentId) throw new BadRequestException('Use version history to remove an old version.');
      if (file.isDeleted) return 0;
      const entitlement = await this.billing.getEntitlement(user.uid, tx);
      const days = planFeatures(entitlement.plan).recoveryDays;
      tx.update(ref, { isDeleted: true, retained: true, users: [], shareExpiresAtByUser: {},
        deletedAt: new Date().toISOString(), deletedBy: user.uid, storageDeletionStatus: 'pending',
        purgeAfter: new Date(Date.now() + days * 86400000).toISOString(), updatedAt: new Date().toISOString() });
      return days;
    });
    if (!recoveryDays) {
      const current = (await ref.get()).data() as CloudenceFileDocument;
      if (!current.purgeAfter || Date.parse(current.purgeAfter) <= Date.now()) await this.purge(id, user.uid);
    }
    return { status: 'success', recoveryDays };
  }
  async list(user: AuthenticatedUser) {
    const snapshot = await this.firebase.db().collection(COLLECTION).where('ownerId', '==', user.uid).where('isDeleted', '==', true).limit(200).get();
    return { files: snapshot.docs.map(doc => ({ ...doc.data(), id: doc.id } as CloudenceFileDocument))
      .filter(file => !file.versionParentId && file.retained && file.storageDeletionStatus !== 'complete')
      .map(file => ({ id: file.id, name: file.name, size: file.size, deletedAt: file.deletedAt,
        purgeAfter: file.purgeAfter, canRestore: !file.isPurging && Date.parse(file.purgeAfter || '') > Date.now() })) };
  }
  async restore(user: AuthenticatedUser, id: string) {
    const db = this.firebase.db(), ref = db.collection(COLLECTION).doc(id);
    await db.runTransaction(async tx => {
      const file = (await tx.get(ref)).data() as CloudenceFileDocument | undefined;
      this.owner(file, user.uid);
      if (!file.isDeleted || !file.retained || file.isPurging || file.versionParentId || !(Date.parse(file.purgeAfter || '') > Date.now())) {
        throw new BadRequestException('This file is no longer available for recovery.');
      }
      // Sharing is deliberately not restored; the owner can grant access again.
      tx.update(ref, { isDeleted: false, retained: false, users: [], shareExpiresAtByUser: {},
        purgeAfter: FieldValue.delete(), storageDeletionStatus: FieldValue.delete(), updatedAt: new Date().toISOString() });
    });
    return { status: 'success' };
  }
  async purge(id: string, uid?: string) {
    const db = this.firebase.db(), ref = db.collection(COLLECTION).doc(id);
    const claimed = await db.runTransaction(async tx => {
      const file = (await tx.get(ref)).data() as CloudenceFileDocument | undefined;
      if (uid) this.owner(file, uid);
      if (!file || file.storageDeletionStatus === 'complete') return [];
      if (!file.isDeleted) throw new BadRequestException('Move the file to deleted files before deleting permanently.');
      const nodes = [{ ref, file }];
      for (const versionId of file.versions || []) {
        const versionRef = db.collection(COLLECTION).doc(versionId);
        const version = (await tx.get(versionRef)).data() as CloudenceFileDocument | undefined;
        if (version?.versionParentId === id && version.ownerId === file.ownerId && version.storageDeletionStatus !== 'complete') nodes.push({ ref: versionRef, file: version });
      }
      for (const node of nodes) tx.update(node.ref, { isDeleted: true, isPurging: true });
      return nodes;
    });
    for (const { file } of claimed) {
      if (file.storageProvider === 'r2' && file.storageKey) await this.r2.delete(file.storageKey);
      else if (file.publicId) await this.cloudinary.delete(file.publicId, file.resourceType as 'image' | 'video' | 'raw', file.deliveryType === 'authenticated' ? 'authenticated' : 'upload');
      else throw new BadRequestException('The file storage reference is missing.');
    }
    if (claimed.length) await db.runTransaction(async tx => {
      const current = await Promise.all(claimed.map(node => tx.get(node.ref)));
      const ownerId = claimed[0].file.ownerId;
      const quota = await readCloudenceQuota(db, tx, ownerId);
      current.forEach((snapshot, index) => {
        const file = snapshot.data() as CloudenceFileDocument;
        if (file.storageDeletionStatus === 'complete') return;
        quota.used = Math.max(0, quota.used - file.size);
        quota[file.type].size = Math.max(0, quota[file.type].size - file.size);
        tx.update(claimed[index].ref, { retained: false, storageDeletionStatus: 'complete',
          storageDeletedAt: new Date().toISOString(), purgeAfter: FieldValue.delete(), versions: [] });
      });
      tx.set(db.collection(QUOTA_COLLECTION).doc(ownerId), { ...quota, updatedAt: new Date().toISOString() });
    });
    return { status: 'success' };
  }
  async cleanup() {
    if (this.busy) return;
    this.busy = true;
    try {
      const snapshot = await this.firebase.db().collection(COLLECTION).where('isDeleted', '==', true)
        .where('purgeAfter', '<=', new Date().toISOString()).limit(50).get();
      for (const doc of snapshot.docs) {
        try { await this.purge(doc.id); } catch { this.logger.warn('A retained object could not be cleaned up; it remains accounted for and will retry.'); }
      }
    } finally { this.busy = false; }
  }
}
