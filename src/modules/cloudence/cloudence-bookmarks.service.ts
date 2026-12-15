import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';
import { AuthenticatedUser } from '../auth/authenticated-user';
import { CloudenceFoldersService } from './cloudence-folders.service';
import { CloudenceService } from './cloudence.service';
import { CloudenceFileDocument } from './cloudence.types';
import { COLLECTION } from './cloudence.constants';

export const BOOKMARK_COLLECTION = 'cloudence_bookmarks';
export type BookmarkState = { starred: string[]; pinned: string[] };
const PAGE_SIZE = 100;

@Injectable()
export class CloudenceBookmarksService {
  constructor(
    private readonly firebase: FirebaseAdminService,
    private readonly folders: CloudenceFoldersService,
    private readonly files: CloudenceService,
  ) {}

  private ref(user: AuthenticatedUser) {
    return this.firebase.db().collection(BOOKMARK_COLLECTION).doc(user.uid);
  }

  private state(data?: FirebaseFirestore.DocumentData): BookmarkState {
    return { starred: data?.starred || [], pinned: data?.pinned || [] };
  }

  async read(user: AuthenticatedUser) {
    const [saved, settings] = await Promise.all([this.ref(user).get(), this.folders.read(user)]);
    const state = this.state(saved.data());
    const folders = settings.folders.filter(folder => state.pinned.includes(folder.id));
    return { ...state, pinned: folders.map(folder => folder.id), folders };
  }

  async set(user: AuthenticatedUser, kind: unknown, id: unknown, enabled: unknown) {
    if ((kind !== 'starred' && kind !== 'pinned') || typeof enabled !== 'boolean' ||
      typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id) || ['__proto__', 'constructor', 'prototype'].includes(id)) {
      throw new BadRequestException('Choose a valid file or folder and a boolean enabled value.');
    }
    const key = kind as keyof BookmarkState;
    return this.firebase.db().runTransaction(async transaction => {
      const ref = this.ref(user);
      const state = this.state((await transaction.get(ref)).data());
      if (key === 'pinned') {
        const settings = (await transaction.get(this.firebase.db().collection('cloudenceFolders').doc(user.uid))).data();
        const folders = (settings?.folders || []) as { id: string }[];
        state.pinned = state.pinned.filter(value => folders.some(folder => folder.id === value));
        if (enabled && !folders.some(folder => folder.id === id)) throw new NotFoundException('Folder was not found.');
      }
      // Removing an inaccessible/deleted bookmark must still be possible.
      if (enabled) {
        if (key === 'starred') {
          const file = await this.folders.readable((await transaction.get(this.firebase.db().collection(COLLECTION).doc(id))).data() as CloudenceFileDocument | undefined, user, transaction);
          if (file.versionParentId || file.isPurging) throw new NotFoundException('File was not found.');
        }
      }
      if (state[key].includes(id) === enabled) return { status: 'success' };
      if (enabled && state[key].length >= (key === 'starred' ? 500 : 100)) {
        throw new BadRequestException(key === 'starred' ? 'You can star up to 500 files.' : 'You can pin up to 100 folders.');
      }
      state[key] = enabled ? [id, ...state[key]] : state[key].filter(value => value !== id);
      transaction.set(ref, state);
      return { status: 'success' };
    });
  }

  async starredFiles(user: AuthenticatedUser, offset = 0) {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 500) throw new BadRequestException('Invalid page offset.');
    const state = this.state((await this.ref(user).get()).data());
    const ids = state.starred.slice(offset, offset + PAGE_SIZE);
    const settings = await this.folders.read(user);
    const snapshots = ids.length ? await this.firebase.db().getAll(...ids.map(id => this.firebase.db().collection(COLLECTION).doc(id))) : [];
    const accessCache = new Map();
    const documents = (await Promise.all(snapshots.map(async snapshot => {
      let file: CloudenceFileDocument;
      try { file = await this.folders.readable(snapshot.data() as CloudenceFileDocument | undefined, user, undefined, accessCache); } catch { return []; }
      if (file.versionParentId || file.isPurging) return [];
      const safe = this.files.toResponse(file, user);
      // Shared recipients must never see other recipients via this listing.
      if (!safe.isOwner) safe.users = [];
      return [{ ...safe, folderId: settings.placements[file.id] || null }];
    }))).flat();
    return { documents, nextOffset: offset + PAGE_SIZE < state.starred.length ? offset + PAGE_SIZE : null };
  }
}
