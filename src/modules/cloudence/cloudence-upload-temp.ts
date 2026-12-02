import { Injectable, NestInterceptor, ExecutionContext, CallHandler } from '@nestjs/common';
import { diskStorage } from 'multer';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, resolve } from 'node:path';
import { unlink } from 'node:fs/promises';
import { finalize } from 'rxjs/operators';
import type { CloudenceUploadContext } from './cloudence-upload-context';

export const cloudenceUploadStorage = diskStorage({ destination: tmpdir(), filename: (_req, _file, done) => done(null, `cloudence-upload-${randomUUID()}`) });
@Injectable()
export class CloudenceUploadTempCleanup implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) {
    const request = context.switchToHttp().getRequest<CloudenceUploadContext & { file?: Express.Multer.File }>();
    request.cloudenceProcessing = true;
    return next.handle().pipe(finalize(() => {
      request.cloudenceProcessing = false;
      request.releaseCloudenceUpload?.();
      const path = request.file?.path;
      if (path && dirname(resolve(path)) === resolve(tmpdir()) && basename(path).startsWith('cloudence-upload-')) void unlink(path).catch(() => undefined);
    }));
  }
}
