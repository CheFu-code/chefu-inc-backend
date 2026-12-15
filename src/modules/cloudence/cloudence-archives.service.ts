import { BadRequestException, HttpException, Injectable, NotFoundException } from '@nestjs/common';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Writable } from 'node:stream';
import type { ZipArchive } from 'archiver';
import { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';
import { AuthenticatedUser } from '../auth/authenticated-user';
import { CloudenceFoldersService } from './cloudence-folders.service';
import { CloudenceService } from './cloudence.service';
import { CloudenceFileDocument } from './cloudence.types';
import { COLLECTION } from './cloudence.constants';
import { archiveName, uniqueArchiveName } from './cloudence-archive-names';

export type ArchiveInput = { fileIds?: unknown; folderId?: unknown };
export const MAX_ARCHIVE_FILES = 1000;
export const MAX_ARCHIVE_BYTES = 10 * 1024 ** 3;
const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id) && !['__proto__', 'constructor', 'prototype'].includes(id);

@Injectable()
export class CloudenceArchivesService {
  private readonly active = new Set<string>();
  constructor(private readonly firebase: FirebaseAdminService, private readonly folders: CloudenceFoldersService, private readonly files: CloudenceService) {}

  async prepare(user: AuthenticatedUser, input: ArchiveInput) {
    if (!input || Object.keys(input).some(key => !['fileIds', 'folderId'].includes(key)) ||
      (input.folderId !== undefined) === (input.fileIds !== undefined)) throw new BadRequestException('Choose files or one folder.');
    let ids: string[], folderName: string | undefined, sourceOwner: string | undefined;
    const isFolder = input.folderId !== undefined;
    if (isFolder) {
      if (!validId(input.folderId)) throw new BadRequestException('Choose a valid folder.');
      const { folder, settings, shared, ownerId } = await this.folders.resolve(user, input.folderId);
      if (shared) sourceOwner = ownerId;
      folderName = archiveName(folder.name);
      ids = Object.entries(settings.placements).filter(([, id]) => id === folder.id).map(([id]) => id);
    } else {
      if (!Array.isArray(input.fileIds) || !input.fileIds.length || input.fileIds.some(id => !validId(id))) throw new BadRequestException('Select valid files to download.');
      ids = [...new Set(input.fileIds as string[])];
      if (ids.length > 50) throw new BadRequestException('Select up to 50 files per ZIP, or download a whole folder.');
    }
    if (ids.length > MAX_ARCHIVE_FILES) throw new BadRequestException(`ZIP downloads support up to ${MAX_ARCHIVE_FILES} files. Split this download into smaller selections.`);
    const documents: CloudenceFileDocument[] = [];
    let bytes = 0;
    const accessCache = new Map();
    // Bounded metadata batches; never read file contents during preflight.
    for (let start = 0; start < ids.length; start += 100) {
      const snapshots = await this.firebase.db().getAll(...ids.slice(start, start + 100).map(id => this.firebase.db().collection(COLLECTION).doc(id)));
      for (const snapshot of snapshots) {
        let file: CloudenceFileDocument;
        try { file = await this.folders.readable(snapshot.data() as CloudenceFileDocument | undefined, user, undefined, accessCache); }
        catch (error) { if (isFolder) continue; throw error; }
        if (sourceOwner && file.ownerId !== sourceOwner) continue;
        if (file.versionParentId || file.isPurging) { if (isFolder) continue; throw new NotFoundException('File was not found.'); }
        if (file.deliveryType !== 'authenticated') throw new BadRequestException('A file is awaiting protected-storage migration. Please try again later.');
        if (!Number.isSafeInteger(file.size) || file.size < 0) throw new BadRequestException('A file has invalid size metadata.');
        bytes += file.size;
        if (bytes > MAX_ARCHIVE_BYTES) throw new BadRequestException('ZIP downloads support up to 10 GB per archive. Select fewer files.');
        documents.push(file);
      }
    }
    return { documents, bytes, folderName, name: `${folderName || 'Cloudence files'}.zip` };
  }

  async stream(user: AuthenticatedUser, input: ArchiveInput, destination: Writable, onReady: (name: string) => void, signal: AbortSignal) {
    if (this.active.has(user.uid) || this.active.size >= 4) throw new HttpException('An archive download is already running. Please try again shortly.', 429);
    this.active.add(user.uid);
    const controller = new AbortController();
    const abort = () => controller.abort(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    const timer = setTimeout(() => controller.abort(new Error('ZIP download timed out. Please retry.')), 15 * 60_000);
    timer.unref();
    let archive: ZipArchive | undefined, source: Readable | undefined;
    let drained: Promise<void> | undefined;
    try {
      const manifest = await this.prepare(user, input);
      controller.signal.throwIfAborted();
      const { ZipArchive } = await import('archiver');
      archive = new ZipArchive({ zlib: { level: 1 }, forceZip64: true, highWaterMark: 64 * 1024 });
      onReady(manifest.name);
      drained = pipeline(archive, destination, { signal: controller.signal });
      drained.catch(error => controller.abort(error));
      const names = new Set<string>();
      let actualBytes = 0;
      if (manifest.folderName && !manifest.documents.length) archive.append('', { name: `${manifest.folderName}/`, type: 'directory' });
      for (const item of manifest.documents) {
        controller.signal.throwIfAborted();
        // Recheck access immediately before opening each stream; never trust preflight alone.
        const { file, upstream } = await this.files.openContent(user, item.id, { signal: controller.signal });
        if (!upstream.ok || !upstream.body) {
          await upstream.body?.cancel();
          throw new BadRequestException('A file could not be read. Please retry the archive download.');
        }
        source = Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream);
        const counted = new Transform({ transform(chunk: Buffer, _encoding, callback) {
          actualBytes += chunk.length;
          callback(actualBytes > MAX_ARCHIVE_BYTES ? new Error('Archive exceeded the 10 GB limit.') : null, chunk);
        } });
        source.on('error', error => counted.destroy(error));
        source.pipe(counted);
        const name = uniqueArchiveName(file.name, names);
        await this.append(archive, counted, {
          name: manifest.folderName ? `${manifest.folderName}/${name}` : name,
          store: /\.(?:jpe?g|png|webp|gif|mp[34]|mov|webm|zip|gz|pdf|docx|xlsx|pptx)$/i.test(name),
        }, controller.signal);
        source.destroy();
        source = undefined;
      }
      await archive.finalize();
      await drained;
    } catch (error) {
      controller.abort(error);
      archive?.abort();
      source?.destroy();
      await drained?.catch(() => undefined);
      throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      this.active.delete(user.uid);
    }
  }

  private append(archive: ZipArchive, source: Readable, entry: { name: string; store: boolean }, signal: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => { archive.removeListener('entry', done); archive.removeListener('error', fail); source.removeListener('error', fail); signal.removeEventListener('abort', aborted); };
      const done = () => { cleanup(); resolve(); };
      const fail = (error: Error) => { cleanup(); reject(error); };
      const aborted = () => { source.destroy(); fail(new Error('Archive download cancelled.')); };
      archive.once('entry', done);
      archive.once('error', fail);
      source.once('error', fail);
      signal.addEventListener('abort', aborted, { once: true });
      if (signal.aborted) { aborted(); return; }
      archive.append(source, entry);
    });
  }
}
