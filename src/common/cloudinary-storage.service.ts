import { BadRequestException, Injectable } from '@nestjs/common';
import { UploadApiOptions, v2 as cloudinary } from 'cloudinary';
import { Readable } from 'node:stream';
import { assertCloudinaryConfigured } from './env';

export type CloudinaryUploadResult = {
  secure_url: string;
  public_id: string;
  resource_type?: string;
};

export class CloudinaryStorageCapacityError extends Error {
  constructor() {
    super('Cloudinary storage capacity has been reached.');
    this.name = 'CloudinaryStorageCapacityError';
  }
}

function errorRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : undefined;
}

export function isCloudinaryStorageCapacityError(error: unknown): boolean {
  const outer = errorRecord(error);
  if (!outer) return false;
  const nested = errorRecord(outer.error);
  const records = nested ? [outer, nested] : [outer];
  const storageCapacityPattern =
    /\bstorage\b.{0,60}\b(?:full|limit|quota|exceed|reach)|\b(?:full|limit|quota|exceed|reach)\b.{0,60}\bstorage\b/i;
  const storageCapacityCodePattern =
    /(?:storage.*(?:full|limit|quota|exceed)|(?:full|limit|quota|exceed).*storage)/i;
  return records.some((record) => {
    const message = typeof record.message === 'string' ? record.message : '';
    const name = typeof record.name === 'string' ? record.name : '';
    const code = typeof record.code === 'string' ? record.code : '';
    const errorCode = typeof record.error_code === 'string' ? record.error_code : '';
    return (
      storageCapacityPattern.test(message) ||
      storageCapacityCodePattern.test(name) ||
      storageCapacityCodePattern.test(code) ||
      storageCapacityCodePattern.test(errorCode)
    );
  });
}

@Injectable()
export class CloudinaryStorageService {
  constructor() {
    cloudinary.config({
      cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
      api_key: process.env.CLOUDINARY_API_KEY,
      api_secret: process.env.CLOUDINARY_API_SECRET,
      secure: true,
    });
  }

  uploadBuffer(buffer: Buffer, options: UploadApiOptions): Promise<CloudinaryUploadResult> {
    assertCloudinaryConfigured();
    return new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(options, (error, result) => {
        if (error) {
          if (isCloudinaryStorageCapacityError(error)) {
            return reject(new CloudinaryStorageCapacityError());
          }
          return reject(new BadRequestException('File upload failed.'));
        }
        if (!result?.secure_url || !result.public_id) {
          return reject(new BadRequestException('File upload returned no asset.'));
        }
        resolve({
          secure_url: result.secure_url,
          public_id: result.public_id,
          resource_type: result.resource_type,
        });
      });
      Readable.from(buffer).pipe(stream);
    });
  }

  privateDownloadUrl(publicId: string, format: string): string {
    assertCloudinaryConfigured();
    const assetId = publicId.endsWith(`.${format}`)
      ? publicId.slice(0, -(format.length + 1))
      : publicId;
    return cloudinary.utils.private_download_url(assetId, format, {
      resource_type: 'raw',
      type: 'authenticated',
      expires_at: Math.floor(Date.now() / 1000) + 300,
      attachment: true,
    });
  }

  async delete(publicId: string, resourceType: 'image' | 'video' | 'raw', deliveryType: 'upload' | 'authenticated' = 'upload', timeoutMs = 60_000) {
    assertCloudinaryConfigured();
    // The runtime supports timeout; the SDK's destroy overload omits this option.
    const options = {
      resource_type: resourceType,
      type: deliveryType,
      invalidate: true,
      timeout: timeoutMs,
    };
    const result = await cloudinary.uploader.destroy(publicId, options);
    if (result.result !== 'ok' && result.result !== 'not found') {
      throw new Error(`Cloudinary asset deletion failed (${result.result}).`);
    }
  }
}
