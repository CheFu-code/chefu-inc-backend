import { ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { CloudflareR2StorageService } from '../../common/cloudflare-r2-storage.service';
import { CloudinaryStorageCapacityError, CloudinaryStorageService } from '../../common/cloudinary-storage.service';

export async function storeCloudenceUpload(
  r2: CloudflareR2StorageService | undefined,
  cloudinary: CloudinaryStorageService,
  input: { uid: string; email: string; name: string; type: string; contentType: string; sha256: string; buffer: Buffer },
) {
  const provider = process.env.CLOUDENCE_UPLOAD_STORAGE?.trim() || 'r2';
  if (!['r2', 'cloudinary'].includes(provider)) throw new ServiceUnavailableException('Invalid Cloudence upload storage configuration.');
  if (provider === 'cloudinary') {
    try {
      const result = await cloudinary.uploadBuffer(input.buffer, {
        public_id: `chefu/cloudence/${input.uid}/${randomUUID()}`, resource_type: 'auto',
        type: 'authenticated', overwrite: false, flags: 'strip_profile',
        tags: ['chefu', 'cloudence', input.type, input.email],
        context: { original_name: input.name, content_type: input.contentType, sha256: input.sha256 },
      });
      return { storageProvider: 'cloudinary' as const, storageKey: undefined,
        storageUrl: result.secure_url, storedPublicId: result.public_id, resourceType: result.resource_type || 'raw' };
    } catch (error) {
      if (!(error instanceof CloudinaryStorageCapacityError)) throw error;
    }
  }
  if (!r2) throw new ServiceUnavailableException('Cloudflare R2 storage is unavailable.');
  const storageKey = `cloudence/${input.uid}/${randomUUID()}`;
  // R2 failures fail closed; do not silently send primary uploads back to Cloudinary.
  await r2.uploadBuffer(storageKey, input.buffer, input.contentType, input.sha256);
  return { storageProvider: 'r2' as const, storageKey, storageUrl: '', storedPublicId: '', resourceType: 'raw' };
}
