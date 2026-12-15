import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { FieldPath, Transaction } from 'firebase-admin/firestore';
import { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';
import { AuthenticatedUser } from '../auth/authenticated-user';
import { CloudenceFileDocument } from './cloudence.types';
import { COLLECTION } from './cloudence.constants';
import { isSharingExpiredForUser } from './cloudence-sharing';

export type FolderSection = 'documents' | 'images' | 'media' | 'others';
export type CloudenceFolder = { id: string; name: string; section: FolderSection; createdAt: string; color?: string; sharedWith?: string[] };
export type FolderSettings = { folders: CloudenceFolder[]; placements: Record<string, string>; cleanupCursor?: string };
export const MAX_BULK_MOVE = 50;
const FOLDERS_COLLECTION = 'cloudenceFolders';
export const FOLDER_SHARES_COLLECTION = 'cloudenceFolderShares';
const MAX_FOLDERS = 100;
const MAX_PLACEMENTS = 5000;

export function folderSection(type: string): FolderSection {
  return type === 'document' ? 'documents' : type === 'image' ? 'images' : ['audio', 'video'].includes(type) ? 'media' : 'others';
}

@Injectable()
export class CloudenceFoldersService {
  constructor(private readonly firebase: FirebaseAdminService) {}

  assertSection(section: unknown): asserts section is FolderSection {
    if (!['documents', 'images', 'media', 'others'].includes(String(section))) throw new BadRequestException('Choose a valid file section.');
  }

  private ref(user: AuthenticatedUser) { return this.firebase.db().collection(FOLDERS_COLLECTION).doc(user.uid); }
  private settings(value: FirebaseFirestore.DocumentData | undefined): FolderSettings {
    return { folders: value?.folders || [], placements: value?.placements || {}, ...(value?.cleanupCursor ? { cleanupCursor: value.cleanupCursor } : {}) };
  }
  async read(user: AuthenticatedUser) { return this.settings((await this.ref(user).get()).data()); }

  private name(value: unknown) {
    if (typeof value !== 'string') throw new BadRequestException('A folder name is required.');
    const name = value.normalize('NFKC').trim();
    if (!name || name.length > 80 || /[\x00-\x1f\x7f/\\]/.test(name) || ['.', '..'].includes(name)) {
      throw new BadRequestException('Use a folder name of 1–80 characters without slashes or control characters.');
    }
    return name;
  }

  async save(user: AuthenticatedUser, input: { section?: string; name?: string; id?: string; remove?: boolean; color?: unknown }) {
    const colorOnly = Boolean(input.id && !input.remove && input.name === undefined && input.color !== undefined);
    const name = input.remove || colorOnly ? undefined : this.name(input.name);
    if (input.color !== undefined && input.color !== null && (typeof input.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(input.color))) {
      throw new BadRequestException('Choose a valid folder color.');
    }
    const color = typeof input.color === 'string' ? input.color.toLowerCase() : input.color;
    if (!input.id) this.assertSection(input.section);
    const ref = this.ref(user);
    return this.firebase.db().runTransaction(async (transaction) => {
      const state = this.settings((await transaction.get(ref)).data());
      const previous = JSON.stringify(state);
      if (!colorOnly) await this.prune(transaction, user, state);
      const existing = input.id ? state.folders.find((folder) => folder.id === input.id) : undefined;
      if (input.id && !existing) throw new NotFoundException('Folder was not found.');
      if (input.remove) {
        if (existing?.sharedWith?.length) transaction.delete(this.firebase.db().collection(FOLDER_SHARES_COLLECTION).doc(existing.id));
        state.folders = state.folders.filter((folder) => folder.id !== input.id);
        state.placements = Object.fromEntries(Object.entries(state.placements).filter(([, id]) => id !== input.id));
      } else {
        const section = existing?.section || input.section as FolderSection;
        if (name !== undefined && state.folders.some((folder) => folder.id !== input.id && folder.section === section && folder.name.toLowerCase() === name.toLowerCase())) {
          throw new BadRequestException('A folder with that name already exists in this section.');
        }
        if (existing) {
          if (name !== undefined) existing.name = name;
          if (color === null) delete existing.color;
          else if (typeof color === 'string') existing.color = color;
        }
        else {
          if (state.folders.length >= MAX_FOLDERS) throw new BadRequestException(`You can create up to ${MAX_FOLDERS} folders.`);
          state.folders.push({ id: `folder_${randomUUID()}`, name: name!, section, createdAt: new Date().toISOString(), ...(typeof color === 'string' ? { color } : {}) });
        }
      }
      // Replace the map: merge:true would retain placements removed by deleting a folder.
      if (JSON.stringify(state) !== previous) transaction.set(ref, state);
      return { folders: state.folders, status: 'success' };
    });
  }

  assertReadable(file: CloudenceFileDocument | undefined, user: AuthenticatedUser): asserts file is CloudenceFileDocument {
    if (!file || file.isDeleted) throw new NotFoundException('File was not found.');
    if (file.ownerId !== user.uid && (!user.email || !file.users.some((email) => email.toLowerCase() === user.email.toLowerCase()) ||
      isSharingExpiredForUser(file, user.email))) throw new ForbiddenException('You do not have permission to organize this file.');
  }

  /** Folder grants are checked against current owner settings, never a persistent ACL cache. */
  async readable(file: CloudenceFileDocument | undefined, user: AuthenticatedUser, transaction?: Transaction,
    cache = new Map<string, Promise<FolderSettings>>()): Promise<CloudenceFileDocument> {
    try { this.assertReadable(file, user); return file; }
    catch (error) { if (!(error instanceof ForbiddenException)) throw error; }
    if (!file || file.versionParentId || file.isPurging || !user.email) throw new ForbiddenException('You do not have permission to access this file.');
    let pending = cache.get(file.ownerId);
    if (!pending) {
      const ref = this.firebase.db().collection(FOLDERS_COLLECTION).doc(file.ownerId);
      pending = (transaction ? transaction.get(ref) : ref.get()).then(snapshot => this.settings(snapshot.data()));
      cache.set(file.ownerId, pending);
    }
    const settings = await pending;
    const folder = settings.folders.find(value => value.id === settings.placements[file.id]);
    if (!folder || folder.section !== folderSection(file.type) || !folder.sharedWith?.includes(user.email.trim().toLowerCase())) {
      throw new ForbiddenException('You do not have permission to access this file.');
    }
    return file;
  }

  async share(user: AuthenticatedUser, id: string, recipients: unknown) {
    if (!Array.isArray(recipients) || recipients.length > 50 || recipients.some(value => typeof value !== 'string')) throw new BadRequestException('Share with up to 50 email addresses.');
    const users = [...new Set((recipients as string[]).map(value => value.trim().toLowerCase()))];
    if (users.some(value => value.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) || value === user.email.trim().toLowerCase())) throw new BadRequestException('Enter valid email addresses belonging to other people.');
    const ref = this.ref(user);
    return this.firebase.db().runTransaction(async transaction => {
      const settings = this.settings((await transaction.get(ref)).data());
      const folder = settings.folders.find(value => value.id === id);
      if (!folder) throw new NotFoundException('Folder was not found.');
      const index = this.firebase.db().collection(FOLDER_SHARES_COLLECTION).doc(id);
      const indexed = (await transaction.get(index)).data();
      if (indexed && indexed.ownerId !== user.uid) throw new ForbiddenException('Folder sharing belongs to a different owner.');
      if (JSON.stringify(folder.sharedWith || []) !== JSON.stringify(users)) {
        if (users.length) folder.sharedWith = users;
        else delete folder.sharedWith;
        transaction.set(ref, settings);
        if (users.length) transaction.set(index, { ownerId: user.uid, users });
        else transaction.delete(index);
      }
      return { folder };
    });
  }

  async resolve(user: AuthenticatedUser, id: string) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new BadRequestException('Choose a valid folder.');
    const own = await this.read(user);
    const folder = own.folders.find(value => value.id === id);
    if (folder) return { folder, settings: own, ownerId: user.uid, shared: false };
    const index = (await this.firebase.db().collection(FOLDER_SHARES_COLLECTION).doc(id).get()).data();
    if (!index || typeof index.ownerId !== 'string' || !index.users?.includes(user.email.trim().toLowerCase())) throw new NotFoundException('Shared folder was not found.');
    const settings = this.settings((await this.firebase.db().collection(FOLDERS_COLLECTION).doc(index.ownerId).get()).data());
    const shared = settings.folders.find(value => value.id === id && value.sharedWith?.includes(user.email.trim().toLowerCase()));
    if (!shared) throw new NotFoundException('Shared folder was not found.');
    return { folder: shared, settings, ownerId: index.ownerId as string, shared: true };
  }

  sharedResponse(folder: CloudenceFolder, ownerId: string) {
    const { sharedWith: _recipients, ...safe } = folder;
    return { ...safe, ownerId, readOnly: true as const };
  }

  async received(user: AuthenticatedUser, cursor?: string) {
    if (cursor && !/^[a-zA-Z0-9_-]{1,128}$/.test(cursor)) throw new BadRequestException('Invalid shared folders page.');
    let query = this.firebase.db().collection(FOLDER_SHARES_COLLECTION).where('users', 'array-contains', user.email.trim().toLowerCase()).orderBy(FieldPath.documentId()).limit(51);
    if (cursor) query = query.startAfter(cursor);
    const snapshot = await query.get();
    const page = snapshot.docs.slice(0, 50);
    const ownerIds = [...new Set(page.map(value => value.data().ownerId).filter((id): id is string => typeof id === 'string' && id !== user.uid))];
    const owners = ownerIds.length ? await this.firebase.db().getAll(...ownerIds.map(id => this.firebase.db().collection(FOLDERS_COLLECTION).doc(id))) : [];
    const states = new Map(owners.map((value, index) => [ownerIds[index], this.settings(value.data())]));
    const folders = page.flatMap(value => {
      const ownerId = value.data().ownerId as string;
      const folder = states.get(ownerId)?.folders.find(folder => folder.id === value.id && folder.sharedWith?.includes(user.email.trim().toLowerCase()));
      return folder ? [this.sharedResponse(folder, ownerId)] : [];
    });
    return { folders, nextFolderCursor: snapshot.docs.length > 50 ? page[page.length - 1].id : null };
  }

  private place(state: FolderSettings, file: CloudenceFileDocument, folderId: unknown) {
    if (folderId === null || folderId === '') { delete state.placements[file.id]; return; }
    if (typeof folderId !== 'string') throw new BadRequestException('Choose a folder or the section root.');
    const folder = state.folders.find((folder) => folder.id === folderId);
    if (!folder) throw new NotFoundException('Folder was not found.');
    if (folder.section !== folderSection(file.type)) throw new BadRequestException('The file and folder must belong to the same section.');
    if (!state.placements[file.id] && Object.keys(state.placements).length >= MAX_PLACEMENTS) throw new BadRequestException(`You can organize up to ${MAX_PLACEMENTS} files in folders.`);
    state.placements[file.id] = folderId;
  }

  async move(user: AuthenticatedUser, fileId: string, folderId: unknown) {
    return this.moveMany(user, [fileId], folderId);
  }

  private validIds(value: unknown): string[] {
    if (!Array.isArray(value) || !value.length || value.length > MAX_BULK_MOVE || value.some((id) => typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id) || ['__proto__', 'constructor', 'prototype'].includes(id))) {
      throw new BadRequestException(`Select between 1 and ${MAX_BULK_MOVE} valid files.`);
    }
    return [...new Set(value)];
  }

  async moveMany(user: AuthenticatedUser, fileIds: unknown, folderId: unknown) {
    const ids = this.validIds(fileIds);
    const ref = this.ref(user);
    return this.firebase.db().runTransaction(async (transaction) => {
      const state = this.settings((await transaction.get(ref)).data());
      const previous = JSON.stringify(state);
      const files = await Promise.all(ids.map(async (id) => {
        const file = (await transaction.get(this.firebase.db().collection(COLLECTION).doc(id))).data() as CloudenceFileDocument | undefined;
        return this.readable(file, user, transaction);
      }));
      const cleaned = await this.prune(transaction, user, state, new Map(files.map((file) => [file.id, file])));
      for (const file of files) this.place(state, file, folderId);
      if (JSON.stringify(state) !== previous) transaction.set(ref, state);
      return { status: 'success', moved: files.length, cleaned: cleaned.cleaned, folderId: folderId || null };
    });
  }

  private async prune(transaction: Transaction, user: AuthenticatedUser, state: FolderSettings, known = new Map<string, CloudenceFileDocument>(), batchSize = 20) {
    const allIds = Object.keys(state.placements).sort();
    const after = state.cleanupCursor ? allIds.filter((id) => id > state.cleanupCursor!) : allIds;
    const candidates = after.length ? after : allIds;
    const ids = candidates.slice(0, batchSize);
    let cleaned = 0;
    await Promise.all(ids.map(async (id) => {
      const folder = state.folders.find((folder) => folder.id === state.placements[id]);
      if (!folder) { delete state.placements[id]; cleaned++; return; }
      const file = known.get(id) || (await transaction.get(this.firebase.db().collection(COLLECTION).doc(id))).data() as CloudenceFileDocument | undefined;
      try {
        const readable = await this.readable(file, user, transaction);
        if (folder.section !== folderSection(readable.type)) { delete state.placements[id]; cleaned++; }
      }
      catch (error) {
        if (!(error instanceof NotFoundException || error instanceof ForbiddenException)) throw error;
        delete state.placements[id];
        cleaned++;
      }
    }));
    if (ids.length) state.cleanupCursor = ids[ids.length - 1];
    else delete state.cleanupCursor;
    return { cleaned, checked: ids.length, remaining: Math.max(0, candidates.length - ids.length) };
  }

  async cleanup(user: AuthenticatedUser) {
    const ref = this.ref(user);
    return this.firebase.db().runTransaction(async (transaction) => {
      const state = this.settings((await transaction.get(ref)).data());
      const previous = JSON.stringify(state);
      const result = await this.prune(transaction, user, state, new Map(), 100);
      if (JSON.stringify(state) !== previous) transaction.set(ref, state);
      return { status: 'success', ...result };
    });
  }

  async removePlacement(transaction: Transaction, user: AuthenticatedUser, fileId: string) {
    const ref = this.ref(user);
    const state = this.settings((await transaction.get(ref)).data());
    if (state.placements[fileId]) {
      delete state.placements[fileId];
      transaction.set(ref, state);
    }
  }

  async placeUpload(transaction: Transaction, user: AuthenticatedUser, file: CloudenceFileDocument, folderId: string) {
    const ref = this.ref(user);
    const state = this.settings((await transaction.get(ref)).data());
    this.place(state, file, folderId);
    transaction.set(ref, state);
  }

  validateDestination(state: FolderSettings, section: string, folderId: string) {
    this.assertSection(section);
    const folder = state.folders.find((folder) => folder.id === folderId && folder.section === section);
    if (!folder) throw new NotFoundException('Folder was not found in this section.');
    return folder;
  }
}
