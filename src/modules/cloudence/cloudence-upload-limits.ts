import { BadRequestException } from '@nestjs/common';

const MB = 1024 * 1024;
export const MAX_PRO_UPLOAD_BYTES = 100 * MB;
export const MAX_PLUS_UPLOAD_BYTES = 250 * MB;

export function cloudenceUploadLimit(name: string, mime: string, plan: 'free' | '50gb' | '100gb' = 'free') {
  const extension = name.includes('.') ? name.split('.').at(-1)?.toLowerCase() || '' : '';
  const contentType = mime.toLowerCase();
  let megabytes = 50;
  let category = 'media files';
  if (extension === 'svg' || contentType.includes('svg')) {
    megabytes = 5; category = 'vector SVG files';
  } else if (contentType.startsWith('text/') || ['txt', 'json', 'xml', 'yaml', 'yml', 'md', 'csv', 'log', 'env', 'conf'].includes(extension)) {
    megabytes = 10; category = 'text and data documents';
  } else if (contentType.startsWith('image/') || ['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(extension)) {
    megabytes = 20; category = 'image files';
  } else if (contentType.includes('pdf') || ['pdf', 'docx', 'xlsx', 'pptx', 'doc', 'xls', 'ppt'].includes(extension)) {
    megabytes = 25; category = 'PDF and office documents';
  }
  if (plan === '50gb') megabytes *= 2;
  if (plan === '100gb') megabytes *= 5;
  return { maxBytes: megabytes * MB, label: `${megabytes} MB for ${category}` };
}

export function assertCloudenceUploadSize(name: string, mime: string, bytes: number, plan: 'free' | '50gb' | '100gb') {
  const limit = cloudenceUploadLimit(name, mime, plan);
  if (bytes > limit.maxBytes) throw new BadRequestException(`File size exceeds allowed limit (${limit.label}).`);
  return limit;
}
