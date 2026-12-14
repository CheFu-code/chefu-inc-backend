import { BadRequestException, NotFoundException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { CloudenceFileDocument } from './cloudence.types';

export const OCR_COLLECTION = 'cloudence_content_indexes';
export const OCR_LIMITS = { bytes: 20 * 1024 ** 2, pages: 30, characters: 100_000, boxes: 100, tokens: 4096 } as const;
export const OCR_LEASE_MS = 20 * 60_000;
export type ContentBox = { text: string; confidence: number | null; level?: 'block' | 'line' | 'element'; x0: number; y0: number; x1: number; y1: number };
export type ContentPage = { page: number; text: string; source: 'text' | 'ocr'; confidence: number | null; width: number; height: number; boxes: ContentBox[] };
export type ContentIndex = {
  ownerId: string; revision: string; state: 'processing' | 'completed' | 'failed' | 'pending'; language: 'eng';
  lease?: string; leaseUntil?: number; pages?: ContentPage[]; terms?: string[]; normalized?: string;
  confidence?: number | null; truncated?: boolean; updatedAt: string;
};
export function validOcrId(value: unknown): string {
  if (typeof value !== 'string' || !/^[\w-]{1,160}$/.test(value)) throw new BadRequestException('Invalid file identifier.');
  return value;
}
export function assertOcrFile(file: CloudenceFileDocument | undefined, uid: string): asserts file is CloudenceFileDocument {
  // A shared file is not an owned searchable document. Do not reveal its existence.
  if (!file || file.ownerId !== uid || file.isDeleted || file.versionParentId || file.isPurging || file.storageDeletionStatus === 'complete') throw new NotFoundException('File was not found.');
  if (!['jpg', 'jpeg', 'png', 'webp', 'pdf'].includes(file.extension.toLowerCase()) || !['image', 'document'].includes(file.type)) throw new BadRequestException('This file does not support content search.');
  if (file.size <= 0 || file.size > OCR_LIMITS.bytes) throw new BadRequestException('Content search supports files up to 20 MB.');
}
export function contentRevision(file: CloudenceFileDocument) {
  return createHash('sha256').update(`${file.sha256 || file.storageKey || file.publicId || file.url}:${file.size}:eng:v1`).digest('hex');
}
export function normalizeContent(text: string) { return text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim(); }
export function contentTerms(normalized: string) {
  return [...new Set(normalized.split(' ').filter(Boolean))].map(word => createHash('sha256').update(word).digest('hex').slice(0, 32));
}
const finite = (value: unknown, maximum: number) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= maximum;
export function validateContentPages(input: unknown): ContentPage[] {
  if (!Array.isArray(input) || !input.length || input.length > OCR_LIMITS.pages) throw new BadRequestException('Supply between 1 and 30 pages.');
  let characters = 0;
  return input.map((page, index) => {
    if (!page || page.page !== index + 1 || typeof page.text !== 'string' || !['text', 'ocr'].includes(page.source) ||
      !finite(page.width, 100_000) || !finite(page.height, 100_000) || !page.width || !page.height ||
      !(page.confidence === null || finite(page.confidence, 100)) || !Array.isArray(page.boxes) || page.boxes.length > OCR_LIMITS.boxes) throw new BadRequestException('Invalid extracted page.');
    characters += page.text.length;
    if (characters > OCR_LIMITS.characters) throw new BadRequestException('Extracted text exceeds the content limit.');
    const boxes: ContentBox[] = page.boxes.map((box: ContentBox) => {
      if (!box || typeof box.text !== 'string' || box.text.length > 300 || !(box.confidence === null || finite(box.confidence, 100)) ||
        (box.level !== undefined && !['block', 'line', 'element'].includes(box.level)) ||
        !finite(box.x0, page.width) || !finite(box.x1, page.width) || !finite(box.y0, page.height) || !finite(box.y1, page.height) || box.x1 < box.x0 || box.y1 < box.y0) throw new BadRequestException('Invalid text coordinates.');
      return { text: box.text, confidence: box.confidence, ...(box.level ? { level: box.level } : {}), x0: box.x0, y0: box.y0, x1: box.x1, y1: box.y1 };
    });
    return { page: page.page, text: page.text.replace(/\u0000/g, ''), source: page.source, confidence: page.confidence, width: page.width, height: page.height, boxes };
  });
}
export function contentSnippet(text: string, query: string) {
  const words = query.match(/[\p{L}\p{N}]+/gu) || [];
  const position = Math.max(0, text.toLocaleLowerCase().indexOf(words[0]?.toLocaleLowerCase() || ''));
  const start = Math.max(0, position - 65);
  return `${start ? '…' : ''}${text.slice(start, start + 220).replace(/\s+/g, ' ')}${text.length > start + 220 ? '…' : ''}`;
}
