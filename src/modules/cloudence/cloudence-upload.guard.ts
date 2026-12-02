import { BadRequestException, CanActivate, ExecutionContext, HttpException, HttpStatus, Injectable, UnauthorizedException } from '@nestjs/common';
import { Request, Response } from 'express';
import { RuntimeLimitService } from '../../common/runtime-limit.service';
import { AuthenticatedUser } from '../auth/authenticated-user';
import { MAX_PLUS_UPLOAD_BYTES } from './cloudence-upload-limits';
import type { CloudenceUploadContext } from './cloudence-upload-context';

/** Run after authentication and before Multer reads the multipart body. */
@Injectable()
export class CloudenceUploadGuard implements CanActivate {
  private readonly activeUsers = new Map<string, number>();
  private activeUploads = 0;
  private reservedBytes = 0;
  constructor(private readonly runtimeLimits: RuntimeLimitService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const request = http.getRequest<Request & CloudenceUploadContext & { user?: AuthenticatedUser }>();
    if (!request.user) throw new UnauthorizedException('Authentication required.');
    const response = http.getResponse<Response>();
    const uid = request.user.uid;
    const declared = Number(request.headers?.['content-length']);
    const reservation = 2 * (Number.isFinite(declared) && declared > 0 ? Math.min(declared, MAX_PLUS_UPLOAD_BYTES + 65536) : MAX_PLUS_UPLOAD_BYTES + 65536);
    if ((this.activeUsers.get(uid) || 0) >= 3 || this.activeUploads >= 6 || this.reservedBytes + reservation > 512 * 1024 ** 2) {
      response.setHeader('Retry-After', '1');
      throw new HttpException('Uploads are busy. Please wait before uploading more files.', HttpStatus.TOO_MANY_REQUESTS);
    }
    this.activeUsers.set(uid, (this.activeUsers.get(uid) || 0) + 1);
    this.activeUploads++;
    this.reservedBytes += reservation;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.activeUploads--;
      this.reservedBytes = Math.max(0, this.reservedBytes - reservation);
      const remaining = (this.activeUsers.get(uid) || 1) - 1;
      if (remaining) this.activeUsers.set(uid, remaining); else this.activeUsers.delete(uid);
    };
    response.once('finish', release);
    // A disconnected client does not stop scanning/storage promises already running.
    // Hold its reservation until the outer upload interceptor actually finishes.
    request.releaseCloudenceUpload = release;
    response.once('close', () => { if (!request.cloudenceProcessing) release(); });
    try {
      const limit = await this.runtimeLimits.reserve({
        collection: 'cloudence_upload_limits', key: uid, limit: 15, windowMs: 60_000,
      });
      if (limit.limited) {
        response.setHeader('Retry-After', String(limit.retryAfterSeconds));
        throw new HttpException('Upload rate limit reached. Please wait a minute before uploading more files.', HttpStatus.TOO_MANY_REQUESTS);
      }
      if (request.destroyed || response.destroyed) throw new BadRequestException('The upload connection closed.');
      return true;
    } catch (error) {
      release();
      throw error;
    }
  }
}
