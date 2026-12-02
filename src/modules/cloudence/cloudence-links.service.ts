import { BadRequestException, ForbiddenException, HttpException, Injectable, NotFoundException } from '@nestjs/common';
import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { Timestamp, Transaction } from 'firebase-admin/firestore';
import { v2 as cloudinary } from 'cloudinary';
import { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';
import { CloudenceBillingService } from './cloudence-billing.service';
import { RuntimeLimitService } from '../../common/runtime-limit.service';
import { COLLECTION, LINK_COLLECTION } from './cloudence.constants';
import type { CloudenceFileDocument } from './cloudence.types';
import type { AuthenticatedUser } from '../auth/authenticated-user';
import { assertVersionOwner } from './cloudence-versions';

const scrypt = promisify(scryptCallback);
export const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
type Link = { ownerId: string; fileId: string; salt: string; passwordHash: string; expiresAt: Timestamp;
  downloads: number; maxDownloads: number; revoked: boolean; createdAt: string };
export function linkOptions(body: { password?: unknown; days?: unknown; maxDownloads?: unknown } = {}) {
  if (!body || typeof body !== 'object') throw new BadRequestException('Provide link settings.');
  if (typeof body.password !== 'string' || body.password.length < 8 || body.password.length > 128) throw new BadRequestException('Use a password with 8–128 characters.');
  const days = body.days ?? 7, maxDownloads = body.maxDownloads ?? 10;
  if (!Number.isInteger(days) || Number(days) < 1 || Number(days) > 30 || !Number.isInteger(maxDownloads) || Number(maxDownloads) < 1 || Number(maxDownloads) > 10000) {
    throw new BadRequestException('Choose 1–30 days and 1–10,000 download sessions.');
  }
  return { password: body.password, days: Number(days), maxDownloads: Number(maxDownloads) };
}
@Injectable()
export class CloudenceLinksService {
  private activeHashes = 0;
  constructor(private readonly firebase: FirebaseAdminService, private readonly billing: CloudenceBillingService,
    private readonly limits: RuntimeLimitService) {}
  private async hashPassword(password: string, salt: string) {
    // Keep expensive scrypt work out of an unbounded libuv queue.
    if (this.activeHashes >= 2) throw new HttpException('Password checks are busy. Please try again shortly.', 429);
    this.activeHashes++;
    try { return await scrypt(password, salt, 32) as Buffer; }
    finally { this.activeHashes--; }
  }
  private async file(user: AuthenticatedUser, id: string) {
    const file = (await this.firebase.db().collection(COLLECTION).doc(id).get()).data() as CloudenceFileDocument | undefined;
    assertVersionOwner(file, user.uid); return file;
  }
  async create(user: AuthenticatedUser, id: string, body: Parameters<typeof linkOptions>[0]) {
    const options = linkOptions(body);
    await this.file(user, id);
    if ((await this.billing.getEntitlement(user.uid)).plan !== '100gb') throw new ForbiddenException('Protected links require Pro Plus.');
    const origin = process.env.CLOUDENCE_R2_DELIVERY_URL;
    if (!origin || new URL(origin).protocol !== 'https:') throw new BadRequestException('Private file delivery is not configured.');
    const limit = await this.limits.reserve({ collection: 'cloudence_link_limits', key: `create:${user.uid}`, limit: 20, windowMs: 3600000 });
    if (limit.limited) throw new HttpException('Please wait before creating more links.', 429);
    const token = randomBytes(32).toString('base64url'), salt = randomBytes(16).toString('hex');
    const passwordHash = (await this.hashPassword(options.password, salt)).toString('hex');
    const db = this.firebase.db(), ref = db.collection(LINK_COLLECTION).doc(tokenHash(token));
    await db.runTransaction(async tx => {
      const file = (await tx.get(db.collection(COLLECTION).doc(id))).data() as CloudenceFileDocument | undefined;
      assertVersionOwner(file, user.uid);
      if (file.deliveryType !== 'authenticated') throw new BadRequestException('This file must finish its protected-storage migration first.');
      if ((await this.billing.getEntitlement(user.uid, tx)).plan !== '100gb') throw new ForbiddenException('Protected links require Pro Plus.');
      const active = await tx.get(db.collection(LINK_COLLECTION).where('fileId', '==', id).where('ownerId', '==', user.uid).where('revoked', '==', false).where('expiresAt', '>', Timestamp.now()).limit(20));
      if (active.docs.filter(doc => (doc.data() as Link).expiresAt.toMillis() > Date.now()).length >= 20) throw new BadRequestException('Revoke an existing link before creating more. Each file supports 20 active links.');
      const currentRevision = file.protectedLinkRevision;
      tx.update(db.collection(COLLECTION).doc(id), {
        protectedLinkRevision: typeof currentRevision === 'number' && Number.isSafeInteger(currentRevision)
          ? currentRevision + 1
          : 1,
      });
      tx.set(ref, { ownerId: user.uid, fileId: id, salt, passwordHash,
        expiresAt: Timestamp.fromMillis(Date.now() + options.days * 86400000),
        downloads: 0, maxDownloads: options.maxDownloads, revoked: false, createdAt: new Date().toISOString() } satisfies Link);
    });
    return { url: new URL(`/s/${token}`, origin).toString() };
  }
  async list(user: AuthenticatedUser, id: string) {
    await this.file(user, id);
    const snapshot = await this.firebase.db().collection(LINK_COLLECTION).where('fileId', '==', id).where('ownerId', '==', user.uid).where('revoked', '==', false).where('expiresAt', '>', Timestamp.now()).limit(20).get();
    return { links: snapshot.docs.map(doc => { const link = doc.data() as Link; return { id: doc.id, createdAt: link.createdAt,
      expiresAt: link.expiresAt.toDate().toISOString(), downloads: link.downloads, maxDownloads: link.maxDownloads, revoked: link.revoked }; }) };
  }
  async revoke(user: AuthenticatedUser, id: string, linkId: string) {
    if (!/^[a-f0-9]{64}$/.test(linkId)) throw new NotFoundException();
    const db = this.firebase.db(), ref = db.collection(LINK_COLLECTION).doc(linkId);
    await db.runTransaction(async tx => {
      const link = (await tx.get(ref)).data() as Link | undefined;
      if (!link || link.fileId !== id || link.ownerId !== user.uid) throw new NotFoundException();
      tx.update(ref, { revoked: true });
    });
    return { status: 'success' };
  }
  private ref(token: string) {
    if (!tokenPattern.test(token)) throw new NotFoundException('Link is unavailable.');
    return this.firebase.db().collection(LINK_COLLECTION).doc(tokenHash(token));
  }
  private async live(tx: Transaction, link: Link | undefined) {
    if (!link || link.revoked || link.expiresAt.toMillis() <= Date.now()) throw new ForbiddenException('Link expired or was revoked.');
    const [snapshot, entitlement] = await Promise.all([
      tx.get(this.firebase.db().collection(COLLECTION).doc(link.fileId)), this.billing.getEntitlement(link.ownerId, tx),
    ]);
    const file = snapshot.data() as CloudenceFileDocument | undefined;
    if (!file || file.isDeleted || file.isPurging || file.versionParentId || file.ownerId !== link.ownerId || file.deliveryType !== 'authenticated') throw new NotFoundException('File is unavailable.');
    if (entitlement.plan !== '100gb') throw new ForbiddenException('Link is unavailable.');
    return file;
  }
  async unlock(token: string, password: unknown, ip: string) {
    const ref = this.ref(token);
    const [rate, linkRate] = await Promise.all([
      this.limits.reserve({ collection: 'cloudence_link_limits', key: `unlock:${ip}`, limit: 10, windowMs: 60000 }),
      this.limits.reserve({ collection: 'cloudence_link_limits', key: `link:${ref.id}`, limit: 60, windowMs: 60000 }),
    ]);
    if (rate.limited || linkRate.limited) throw new HttpException('Too many attempts. Try again later.', 429);
    if (typeof password !== 'string' || password.length > 128) throw new ForbiddenException('Password is incorrect or link is unavailable.');
    const link = (await ref.get()).data() as Link | undefined;
    if (!link || link.revoked || link.expiresAt.toMillis() <= Date.now()) throw new ForbiddenException('Password is incorrect or link is unavailable.');
    if (link.downloads >= link.maxDownloads) throw new ForbiddenException('The download limit was reached.');
    const candidate = await this.hashPassword(password, link.salt);
    if (!timingSafeEqual(candidate, Buffer.from(link.passwordHash, 'hex'))) throw new ForbiddenException('Password is incorrect or link is unavailable.');
    const ticket = randomBytes(32).toString('base64url');
    await this.firebase.db().runTransaction(async tx => {
      const current = (await tx.get(ref)).data() as Link | undefined;
      await this.live(tx, current);
      if (!current || current.downloads >= current.maxDownloads) throw new ForbiddenException('The download limit was reached.');
      tx.update(ref, { downloads: current.downloads + 1 });
      tx.set(ref.collection('downloadSessions').doc(tokenHash(ticket)), {
        expiresAt: Timestamp.fromMillis(Math.min(current.expiresAt.toMillis(), Date.now() + 10 * 60000)),
      });
    });
    return { ticket };
  }
  async grant(token: string, ticket: string) {
    if (!tokenPattern.test(ticket)) throw new ForbiddenException('Unlock this link first.');
    const ref = this.ref(token);
    return this.firebase.db().runTransaction(async tx => {
      const [linkSnapshot, sessionSnapshot] = await Promise.all([tx.get(ref), tx.get(ref.collection('downloadSessions').doc(tokenHash(ticket)))]);
      const link = linkSnapshot.data() as Link | undefined;
      const session = sessionSnapshot.data();
      if (!session || session.expiresAt.toMillis() <= Date.now()) throw new ForbiddenException('Download session expired.');
      const file = await this.live(tx, link);
      if (file.storageProvider === 'r2' && file.storageKey) return { key: file.storageKey, name: file.name };
      if (!file.publicId || !['image', 'video', 'raw'].includes(file.resourceType)) throw new NotFoundException('File is unavailable.');
      return { name: file.name, upstream: cloudinary.url(file.publicId, { resource_type: file.resourceType,
        ...(file.resourceType !== 'raw' ? { format: file.extension } : {}), type: 'authenticated', sign_url: true, secure: true }) };
    }, { readOnly: true });
  }
}
