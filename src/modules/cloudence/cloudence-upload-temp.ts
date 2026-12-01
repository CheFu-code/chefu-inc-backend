import { Injectable, NestInterceptor, ExecutionContext, CallHandler } from '@nestjs/common';
import { diskStorage } from 'multer';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, resolve } from 'node:path';
import { unlink } from 'node:fs/promises';
import { finalize } from 'rxjs/operators';

export const cloudenceUploadStorage = diskStorage({ destination: tmpdir(), filename: (_req, _file, done) => done(null, `cloudence-upload-${randomUUID()}`) });
@Injectable()
export class CloudenceUploadTempCleanup implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) {
    const request = context.switchToHttp().getRequest<{ file?: Express.Multer.File }>();
    return next.handle().pipe(finalize(() => {
      const path = request.file?.path;
      if (path && dirname(resolve(path)) === resolve(tmpdir()) && basename(path).startsWith('cloudence-upload-')) void unlink(path).catch(() => undefined);
    }));
  }
}
