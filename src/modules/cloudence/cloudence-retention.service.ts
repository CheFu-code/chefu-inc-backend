import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { FieldPath, FieldValue, Timestamp } from 'firebase-admin/firestore';
import { randomUUID } from 'node:crypto';
import { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';
import { AuthenticatedUser } from '../auth/authenticated-user';
import { CloudenceBillingService } from './cloudence-billing.service';
import { CloudflareR2StorageService } from '../../common/cloudflare-r2-storage.service';
import { CloudinaryStorageService } from '../../common/cloudinary-storage.service';
import { COLLECTION, LINK_COLLECTION, QUOTA_COLLECTION } from './cloudence.constants';
import { CloudenceFileDocument } from './cloudence.types';
import { planFeatures } from './cloudence-features';
import { countsTowardQuota, readCloudenceQuota } from './cloudence-quota';
import { CloudenceFoldersService } from './cloudence-folders.service';
import { cleanupShard, isRetentionDue, mapConcurrent, RETENTION_BATCH, RETENTION_LEGACY_MS, RETENTION_POLL_MS } from './cloudence-work';
import { legacyRetentionPage } from './cloudence-retention-legacy';
import { decodeTrashCursor, encodeTrashCursor } from './cloudence-cursors';
import { OCR_COLLECTION } from './cloudence-ocr';

@Injectable()
export class CloudenceRetentionService implements OnModuleInit, OnModuleDestroy {
  private timer?: ReturnType<typeof setInterval>;
  private legacyTimer?: ReturnType<typeof setInterval>;
  private busy = false;
  private legacyBusy = false;
  private startup?: ReturnType<typeof setTimeout>;
  private readonly logger = new Logger(CloudenceRetentionService.name);
  constructor(private readonly firebase: FirebaseAdminService, private readonly billing: CloudenceBillingService,
    private readonly r2: CloudflareR2StorageService, private readonly cloudinary: CloudinaryStorageService,
    private readonly folders: CloudenceFoldersService = new CloudenceFoldersService(firebase)) {}
  onModuleInit() {
    if (process.env.CLOUDENCE_RETENTION_WORKER_ENABLED === 'false') return;
    this.timer = setInterval(() => void this.cleanup().catch(() => this.logger.warn('Retention cleanup will retry.')), RETENTION_POLL_MS);
    this.timer.unref();
    this.legacyTimer = setInterval(() => void this.cleanupLegacy().catch(() => this.logger.warn('Legacy cleanup will retry.')), RETENTION_LEGACY_MS);
    this.legacyTimer.unref();
    this.startup = setTimeout(() => {
      void this.cleanup().catch(() => this.logger.warn('Retention cleanup will retry.'));
      void this.cleanupLegacy().catch(() => this.logger.warn('Legacy cleanup will retry.'));
    }, Math.random() * 5000);
    this.startup.unref();
  }
  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    if (this.legacyTimer) clearInterval(this.legacyTimer);
    if (this.startup) clearTimeout(this.startup);
  }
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
      const deadline = new Date(Date.now() + days * 86400000).toISOString();
      const links = await tx.get(db.collection(LINK_COLLECTION).where('fileId', '==', id).where('ownerId', '==', user.uid).where('revoked', '==', false).where('expiresAt', '>', Timestamp.now()).limit(20));
      await this.folders.removePlacement(tx, user, id);
      for (const link of links.docs) tx.update(link.ref, { revoked: true });
      tx.delete(db.collection(OCR_COLLECTION).doc(id));
      tx.update(ref, { isDeleted: true, retained: true, retentionKind: 'file', users: [], shareExpiresAtByUser: {},
        deletedAt: new Date().toISOString(), deletedBy: user.uid, storageDeletionStatus: 'pending',
        purgeAfter: deadline, cleanupAfter: deadline, cleanupShard: cleanupShard(user.uid), updatedAt: new Date().toISOString() });
      return days;
    });
    if (!recoveryDays) {
      const current = (await ref.get()).data() as CloudenceFileDocument;
      if (!current.purgeAfter || Date.parse(current.purgeAfter) <= Date.now()) await this.purge(id, user.uid);
    }
    return { status: 'success', recoveryDays };
  }
  async list(user: AuthenticatedUser, cursor?: string) {
    const after = decodeTrashCursor(cursor, user.uid);
    let query = this.firebase.db().collection(COLLECTION).where('ownerId', '==', user.uid).where('isDeleted', '==', true)
      .where('retained', '==', true).where('retentionKind', '==', 'file').orderBy('purgeAfter').orderBy(FieldPath.documentId())
      .select('name', 'size', 'deletedAt', 'purgeAfter', 'isPurging', 'retained', 'storageDeletionStatus');
    if (after) query = query.startAfter(after.date, after.id);
    const snapshot = await query.limit(51).get(), page = snapshot.docs.slice(0, 50), last = page.at(-1);
    return { hasMore: snapshot.size > 50, nextCursor: snapshot.size > 50 && last ? encodeTrashCursor(user.uid, last.data().purgeAfter, last.id) : null,
      files: page.map(doc => ({ ...doc.data(), id: doc.id } as CloudenceFileDocument))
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
      tx.update(ref, { cleanupAfter: FieldValue.delete(), cleanupShard: FieldValue.delete() });
    });
    return { status: 'success' };
  }
  async purge(id: string, uid?: string, dueOnly = false) {
    const db = this.firebase.db(), ref = db.collection(COLLECTION).doc(id);
    const leaseToken = randomUUID();
    const claimed = await db.runTransaction(async tx => {
      const file = (await tx.get(ref)).data() as CloudenceFileDocument | undefined;
      if (uid) this.owner(file, uid);
      if (!file || file.storageDeletionStatus === 'complete') return [];
      if (dueOnly && !isRetentionDue(file)) return [];
      if (!file.isDeleted) throw new BadRequestException('Move the file to deleted files before deleting permanently.');
      const nodes = [{ ref, file }];
      const versionRefs = (file.versions || []).slice(0, 5).map(versionId => db.collection(COLLECTION).doc(versionId));
      const versions = versionRefs.length ? await tx.getAll(...versionRefs) : [];
      versions.forEach((snapshot, index) => {
        const versionRef = versionRefs[index];
        const version = snapshot.data() as CloudenceFileDocument | undefined;
        if (version?.versionParentId === id && version.ownerId === file.ownerId && version.storageDeletionStatus !== 'complete') nodes.push({ ref: versionRef, file: version });
      });
      if (nodes.some(node => Number(node.file.purgeLeaseUntil) > Date.now())) throw new ConflictException('Cleanup is already running. Please reload shortly.');
      if (dueOnly && nodes.some(node => node.file.cleanupAfter && Date.parse(node.file.cleanupAfter) > Date.now())) return [];
      for (const node of nodes) tx.update(node.ref, { isDeleted: true, isPurging: true,
        purgeLeaseToken: leaseToken, purgeLeaseUntil: Date.now() + 120_000,
        cleanupShard: cleanupShard(node.file.ownerId), cleanupAfter: new Date(Date.now() + 120_000).toISOString() });
      return nodes;
    });
    if (!claimed.length) return { status: 'success', skipped: true };
    try {
    for (const { file } of claimed) {
      if (file.storageProvider === 'r2' && file.storageKey) await this.r2.delete(file.storageKey, { signal: AbortSignal.timeout(15_000) });
      else if (file.publicId) await this.cloudinary.delete(file.publicId, file.resourceType as 'image' | 'video' | 'raw', file.deliveryType === 'authenticated' ? 'authenticated' : 'upload', 15_000);
      else throw new BadRequestException('The file storage reference is missing.');
    }
    if (claimed.length) await db.runTransaction(async tx => {
      const current = await tx.getAll(...claimed.map(node => node.ref));
      if (current.some(snapshot => snapshot.data()?.purgeLeaseToken !== leaseToken)) throw new ConflictException('Cleanup will be completed by another worker.');
      const ownerId = claimed[0].file.ownerId;
      const quota = await readCloudenceQuota(db, tx, ownerId);
      current.forEach((snapshot, index) => {
        const file = snapshot.data() as CloudenceFileDocument;
        if (file.storageDeletionStatus === 'complete') return;
        if (countsTowardQuota(file)) {
          quota.used = Math.max(0, quota.used - file.size);
          quota[file.type].size = Math.max(0, quota[file.type].size - file.size);
        }
        tx.update(claimed[index].ref, { retained: false, storageDeletionStatus: 'complete',
          storageDeletedAt: new Date().toISOString(), purgeAfter: FieldValue.delete(), cleanupAfter: FieldValue.delete(),
          purgeLeaseToken: FieldValue.delete(), purgeLeaseUntil: FieldValue.delete(), versions: [],
          metadataExpiresAt: Timestamp.fromMillis(Date.now() + 30 * 86400000) });
      });
      tx.set(db.collection(QUOTA_COLLECTION).doc(ownerId), { ...quota, updatedAt: new Date().toISOString() });
    });
    } catch (error) {
      // Back off failed objects so one unavailable asset cannot starve the queue.
      await db.runTransaction(async tx => {
        const current = await tx.getAll(...claimed.map(node => node.ref));
        current.forEach((snapshot, index) => {
          const file = snapshot.data() as CloudenceFileDocument;
          if (file.purgeLeaseToken !== leaseToken || file.storageDeletionStatus === 'complete') return;
          const attempts = Math.min(16, (file.purgeAttempts || 0) + 1);
          tx.update(claimed[index].ref, { purgeAttempts: attempts, purgeLeaseUntil: 0,
            cleanupAfter: new Date(Date.now() + Math.min(86400000, 60_000 * 2 ** (attempts - 1)) + Math.random() * 10_000).toISOString() });
        });
      }).catch(() => this.logger.warn('Cleanup retry scheduling failed; the lease will expire.'));
      throw error;
    }
    return { status: 'success' };
  }
  async cleanup() {
    if (this.busy) return;
    this.busy = true;
    const stats = { processed: 0, failed: 0, skipped: 0, fullPages: 0, oldestLagMs: 0 };
    const started = Date.now(), db = this.firebase.db(), deadline = started + 20_000;
    const process = async (ids: string[]) => mapConcurrent(ids, 4, async id => {
      if (Date.now() >= deadline) return;
      try { const result = await this.purge(id, undefined, true); if (result.skipped) stats.skipped++; else stats.processed++; }
      catch (error) { if (error instanceof ConflictException) stats.skipped++; else stats.failed++; }
    });
    try {
      const snapshot = await db.collection(COLLECTION).where('isDeleted', '==', true)
        .where('cleanupAfter', '<=', new Date(Date.now()).toISOString()).orderBy('cleanupAfter')
        .select('cleanupAfter').limit(RETENTION_BATCH).get();
      if (!snapshot.size) return stats;
      if (snapshot.size === RETENTION_BATCH) stats.fullPages++;
      stats.oldestLagMs = Math.max(0, Date.now() - Date.parse(snapshot.docs[0].data().cleanupAfter));
      await process(snapshot.docs.map(doc => doc.id));
      if (stats.processed || stats.failed) this.logger.log(JSON.stringify({ event: 'cloudence_retention_batch', ...stats, durationMs: Date.now() - started }));
      return stats;
    } finally { this.busy = false; }
  }

  async cleanupLegacy() {
    if (this.legacyBusy) return;
    this.legacyBusy = true;
    try {
      // No main-loop time budget: every discovered legacy ID is attempted before
      // this page completes, preventing a slow page from skipping its tail.
      const ids = await legacyRetentionPage(this.firebase.db());
      await mapConcurrent(ids, 4, async id => {
        try { await this.purge(id, undefined, true); }
        catch (error) { if (!(error instanceof ConflictException)) this.logger.warn('Legacy purge will retry.'); }
      });
    } finally { this.legacyBusy = false; }
  }
}
