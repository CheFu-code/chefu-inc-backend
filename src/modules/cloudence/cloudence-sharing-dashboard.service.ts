import { BadRequestException, Injectable } from '@nestjs/common';
import { FieldPath } from 'firebase-admin/firestore';
import { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';
import { AuthenticatedUser } from '../auth/authenticated-user';
import { COLLECTION, LINK_COLLECTION } from './cloudence.constants';
import { CloudenceService } from './cloudence.service';
import { CloudenceFoldersService, folderSection } from './cloudence-folders.service';
import { CloudenceBillingService } from './cloudence-billing.service';
import type { CloudenceFileDocument } from './cloudence.types';

export type SharingView = 'files' | 'folders' | 'links';

@Injectable()
export class CloudenceSharingDashboardService {
  constructor(private readonly firebase: FirebaseAdminService, private readonly files: CloudenceService,
    private readonly folders: CloudenceFoldersService, private readonly billing: CloudenceBillingService) {}

  async read(user: AuthenticatedUser, view: string = 'files', cursor?: string) {
    if (!['files', 'folders', 'links'].includes(view)) throw new BadRequestException('Choose a valid sharing view.');
    if (cursor && !/^[a-zA-Z0-9_-]{1,128}$/.test(cursor)) throw new BadRequestException('Invalid sharing page.');
    if (view === 'links') return this.links(user, cursor);
    const settings = await this.folders.read(user);
    const base = { links: [], nextCursor: null as string | null, scanned: 0 };
    if (view === 'folders') return { ...base, documents: [], folders: settings.folders.filter(folder => folder.sharedWith?.length), total: 0 };
    let query = this.firebase.db().collection(COLLECTION).where('ownerId', '==', user.uid).orderBy(FieldPath.documentId()).limit(101);
    if (cursor) query = query.startAfter(cursor);
    const snapshot = await query.get();
    const page = snapshot.docs.slice(0, 100);
    const documents = page.flatMap(doc => {
      const file = doc.data() as CloudenceFileDocument;
      if (file.ownerId !== user.uid || file.isDeleted || file.isPurging || file.versionParentId) return [];
      const folder = settings.folders.find(folder => folder.id === settings.placements[file.id] && folder.section === folderSection(file.type));
      if (!file.users.length && !folder?.sharedWith?.length && !file.protectedLinkRevision) return [];
      return [{ ...this.files.toResponse(file, user), folderId: folder?.id || null }];
    });
    return { ...base, documents, total: documents.length, folders: settings.folders, scanned: page.length,
      nextCursor: snapshot.docs.length > 100 ? page[page.length - 1].id : null };
  }

  private async links(user: AuthenticatedUser, cursor?: string) {
    let query = this.firebase.db().collection(LINK_COLLECTION).where('ownerId', '==', user.uid).orderBy(FieldPath.documentId()).limit(101);
    if (cursor) query = query.startAfter(cursor);
    const [snapshot, entitlement] = await Promise.all([query.get(), this.billing.getEntitlement(user.uid)]);
    const page = snapshot.docs.slice(0, 100);
    const ids = [...new Set(page.map(doc => doc.data().fileId).filter((id): id is string => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id)))];
    const files = ids.length ? await this.firebase.db().getAll(...ids.map(id => this.firebase.db().collection(COLLECTION).doc(id))) : [];
    const owned = new Map(files.flatMap(snapshot => {
      const file = snapshot.data() as CloudenceFileDocument | undefined;
      return file?.ownerId === user.uid ? [[snapshot.id, file] as const] : [];
    }));
    const links = page.flatMap(doc => {
      const link = doc.data();
      if (link.ownerId !== user.uid) return [];
      const file = owned.get(link.fileId);
      const available = Boolean(file && !file.isDeleted && !file.isPurging && !file.versionParentId && file.deliveryType === 'authenticated');
      const expires = typeof link.expiresAt?.toMillis === 'function' ? link.expiresAt.toMillis() : NaN;
      const downloads = Number.isSafeInteger(link.downloads) && link.downloads >= 0 ? link.downloads : 0;
      const maxDownloads = Number.isSafeInteger(link.maxDownloads) && link.maxDownloads > 0 ? link.maxDownloads : 0;
      const status = link.revoked ? 'revoked' : !Number.isFinite(expires) || expires <= Date.now() ? 'expired' :
        downloads >= maxDownloads ? 'limit-reached' : !available ? 'unavailable' : entitlement.plan !== '100gb' ? 'plan-inactive' : 'active';
      // Never expose password hashes, salts, raw tokens, session tickets or storage fields.
      return [{ id: doc.id, fileId: String(link.fileId || ''), fileName: file?.name || 'File unavailable',
        createdAt: typeof link.createdAt === 'string' ? link.createdAt : '', expiresAt: Number.isFinite(expires) ? new Date(expires).toISOString() : null,
        downloads, maxDownloads, revoked: Boolean(link.revoked), status, permission: 'download' as const }];
    });
    const documents = [...owned.values()].filter(file => !file.isDeleted && !file.isPurging && !file.versionParentId).map(file => this.files.toResponse(file, user));
    return { links, documents, folders: [], total: documents.length, scanned: page.length,
      nextCursor: snapshot.docs.length > 100 ? page[page.length - 1].id : null };
  }
}
