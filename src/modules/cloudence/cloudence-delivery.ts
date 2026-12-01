import { ServiceUnavailableException, ForbiddenException } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { CloudenceFileDocument } from './cloudence.types';

export function edgeContentUrl(file: CloudenceFileDocument, download = false): string | undefined {
  const configured = process.env.CLOUDENCE_R2_DELIVERY_URL?.trim();
  if (file.storageProvider !== 'r2' || !configured) return undefined;
  const base = new URL(configured);
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash || base.pathname !== '/') {
    throw new ServiceUnavailableException('Cloudence delivery URL must be an HTTPS origin.');
  }
  const url = new URL(`/cloudence/files/${encodeURIComponent(file.id)}/content`, base);
  if (download) url.searchParams.set('download', '1');
  return url.toString();
}

export function assertDeliveryWorker(secret: string | undefined) {
  const expected = process.env.CLOUDENCE_DELIVERY_SECRET?.trim();
  if (!expected || expected.length < 32) throw new ServiceUnavailableException('Cloudence delivery is not configured.');
  const digest = (value: string) => createHash('sha256').update(value).digest();
  if (!secret || !timingSafeEqual(digest(secret), digest(expected))) throw new ForbiddenException('Delivery worker authorization required.');
}
