import { BadRequestException, ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import { FieldPath } from 'firebase-admin/firestore';
import { randomUUID } from 'node:crypto';
import { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';
import type { AuthenticatedUser } from '../auth/authenticated-user';
import { CloudenceBillingService } from './cloudence-billing.service';
import { COLLECTION } from './cloudence.constants';
import type { CloudenceFileDocument } from './cloudence.types';
import { assertOcrFile, contentRevision, contentSnippet, contentTerms, normalizeContent, OCR_COLLECTION, OCR_LEASE_MS, OCR_LIMITS, validOcrId, validateContentPages, type ContentIndex } from './cloudence-ocr';

@Injectable()
export class CloudenceOcrService {
  constructor(private readonly firebase: FirebaseAdminService, private readonly billing: CloudenceBillingService) {}
  private async entitled(uid: string, tx?: FirebaseFirestore.Transaction) {
    const { plan } = await this.billing.getEntitlement(uid, tx);
    if (plan !== '50gb' && plan !== '100gb') throw new ForbiddenException('Content search requires an active Pro or Pro Plus plan.');
  }
  async claim(user: AuthenticatedUser, id: string, language: unknown = 'eng') {
    validOcrId(id);
    if (language !== 'eng') throw new BadRequestException('Only English is currently supported.');
    const db = this.firebase.db(), ref = db.collection(OCR_COLLECTION).doc(id);
    return db.runTransaction(async tx => {
      await this.entitled(user.uid, tx);
      const file = (await tx.get(db.collection(COLLECTION).doc(id))).data() as CloudenceFileDocument | undefined;
      assertOcrFile(file, user.uid);
      const previous = (await tx.get(ref)).data() as ContentIndex | undefined;
      const revision = contentRevision(file);
      if (previous?.ownerId === user.uid && previous.revision === revision) {
        if (previous.state === 'completed') return { state: 'completed', confidence: previous.confidence, truncated: previous.truncated };
        if (previous.state === 'processing' && (previous.leaseUntil || 0) > Date.now()) return { state: 'processing' };
      }
      const lease = randomUUID();
      tx.set(ref, { ownerId: user.uid, revision, state: 'processing', language: 'eng', lease,
        leaseUntil: Date.now() + OCR_LEASE_MS, updatedAt: new Date().toISOString() } satisfies ContentIndex);
      return { state: 'claimed', lease, revision, file: { id, name: file.name, extension: file.extension, size: file.size, ...(file.sha256 ? { sha256: file.sha256 } : {}) } };
    });
  }
  async finish(user: AuthenticatedUser, id: string, body: { lease?: unknown; state?: unknown; pages?: unknown; truncated?: unknown }) {
    validOcrId(id);
    if (!body || typeof body.lease !== 'string' || !/^[\w-]{36}$/.test(body.lease) || !['completed', 'failed', 'pending'].includes(String(body.state))) throw new BadRequestException('Invalid indexing result.');
    const pages = body.state === 'completed' ? validateContentPages(body.pages) : undefined;
    const normalized = pages ? normalizeContent(pages.map(page => page.text).join('\n')) : '';
    const terms = contentTerms(normalized);
    // Never silently omit searchable words: the client can reduce the text budget.
    if (terms.length > OCR_LIMITS.tokens) throw new BadRequestException('Document contains too many unique words to index.');
    if (Buffer.byteLength(JSON.stringify({ pages, normalized, terms }), 'utf8') > 800_000) throw new BadRequestException('Extracted content exceeds the index size limit. Try a smaller document.');
    const db = this.firebase.db(), ref = db.collection(OCR_COLLECTION).doc(id);
    await db.runTransaction(async tx => {
      await this.entitled(user.uid, tx);
      const file = (await tx.get(db.collection(COLLECTION).doc(id))).data() as CloudenceFileDocument | undefined;
      assertOcrFile(file, user.uid);
      const previous = (await tx.get(ref)).data() as ContentIndex | undefined;
      if (previous?.ownerId !== user.uid || previous.state !== 'processing' || previous.lease !== body.lease || previous.revision !== contentRevision(file) || (previous.leaseUntil || 0) <= Date.now()) throw new ConflictException('This indexing job expired or the file changed. Retry indexing.');
      const confidencePages = pages?.filter(page => page.confidence !== null) || [];
      tx.set(ref, { ownerId: user.uid, revision: previous.revision, language: 'eng', state: body.state,
        updatedAt: new Date().toISOString(), ...(pages ? { pages, normalized, terms, truncated: body.truncated === true,
          confidence: confidencePages.length ? confidencePages.reduce((sum, page) => sum + page.confidence!, 0) / confidencePages.length : null } : {}) });
    });
    return { state: body.state };
  }
  async candidates(user: AuthenticatedUser, cursor?: string) {
    await this.entitled(user.uid);
    if (cursor) validOcrId(cursor);
    const db = this.firebase.db();
    let query = db.collection(COLLECTION).where('ownerId', '==', user.uid).orderBy(FieldPath.documentId()).limit(25);
    if (cursor) query = query.startAfter(cursor);
    const batch = await query.get();
    const files = batch.docs.flatMap(doc => {
      const file = { ...doc.data(), id: doc.id } as CloudenceFileDocument;
      try { assertOcrFile(file, user.uid); return [file]; } catch { return []; }
    });
    const indexes = files.length ? await db.getAll(...files.map(file => db.collection(OCR_COLLECTION).doc(file.id))) : [];
    return { files: files.flatMap((file, i) => {
      const index = indexes[i].data() as ContentIndex | undefined;
      return index?.ownerId === user.uid && index.revision === contentRevision(file) &&
        (index.state === 'completed' || (index.state === 'processing' && (index.leaseUntil || 0) > Date.now())) ? [] :
        [{ id: file.id, name: file.name, extension: file.extension, size: file.size }];
    }), nextCursor: batch.size === 25 ? batch.docs.at(-1)!.id : null };
  }
  async search(user: AuthenticatedUser, raw: unknown, cursor?: string) {
    await this.entitled(user.uid);
    if (typeof raw !== 'string' || raw.length > 200) throw new BadRequestException('Search must contain at most 200 characters.');
    const text = normalizeContent(raw), words = text.split(' ').filter(Boolean);
    if (words.length === 0 || words.length > 12 || text.length < 2) throw new BadRequestException('Search for 2–200 characters and up to 12 words.');
    if (cursor) validOcrId(cursor);
    const db = this.firebase.db();
    // Firestore is an exact-token candidate index, never a full-text engine.
    let query = db.collection(OCR_COLLECTION).where('ownerId', '==', user.uid).where('state', '==', 'completed')
      .where('terms', 'array-contains', contentTerms(words[0])[0]).orderBy(FieldPath.documentId()).limit(40);
    if (cursor) query = query.startAfter(cursor);
    const batch = await query.get();
    const matches = batch.docs.filter(doc => ` ${(doc.data() as ContentIndex).normalized || ''} `.includes(` ${text} `));
    const files = matches.length ? await db.getAll(...matches.map(doc => db.collection(COLLECTION).doc(doc.id))) : [];
    const results = matches.flatMap((doc, i) => {
      const index = doc.data() as ContentIndex, file = files[i].data() as CloudenceFileDocument | undefined;
      try { assertOcrFile(file, user.uid); } catch { return []; }
      if (index.revision !== contentRevision(file)) return [];
      const page = index.pages?.find(page => ` ${normalizeContent(page.text)} `.includes(` ${text} `));
      return [{ id: doc.id, name: file.name, extension: file.extension, type: file.type, size: file.size,
        page: page?.page || 1, snippet: contentSnippet(page?.text || index.pages?.map(page => page.text).join('\n') || '', raw),
        confidence: index.confidence ?? null, truncated: index.truncated === true }];
    });
    return { results, nextCursor: batch.size === 40 ? batch.docs.at(-1)!.id : null };
  }
}
