import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  BadRequestException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { readFile } from 'node:fs/promises';
import { cloudenceUploadStorage, CloudenceUploadTempCleanup } from './cloudence-upload-temp';
import { Request, Response } from 'express';
import { AuthGuard } from '../auth/auth.guard';
import { AuthenticatedUser } from '../auth/authenticated-user';
import { CloudenceService } from './cloudence.service';
import { CloudenceSharedAccessService } from './cloudence-shared-access.service';
import { assertDeliveryWorker } from './cloudence-delivery';
import { UpdateCloudenceFileInput } from './cloudence.types';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { CloudenceUploadGuard } from './cloudence-upload.guard';
import { MAX_PLUS_UPLOAD_BYTES } from './cloudence-upload-limits';
import { TrackAppMilestone } from '../tracking/app-milestone.interceptor';

type RequestWithUser = Request & { user?: AuthenticatedUser };

@Controller('cloudence/files')
@UseGuards(AuthGuard)
export class CloudenceController {
  constructor(
    private readonly cloudence: CloudenceService,
    private readonly sharedAccess: CloudenceSharedAccessService,
  ) {}

  @Post()
  @TrackAppMilestone('cloudence', 'firstFileUploaded')
  @UseGuards(CloudenceUploadGuard)
  @UseInterceptors(
    CloudenceUploadTempCleanup,
    FileInterceptor('file', {
      storage: cloudenceUploadStorage,
      limits: { fileSize: MAX_PLUS_UPLOAD_BYTES + 1, fields: 4, fieldSize: 2048, files: 1 },
    }),
  )
  async upload(
    @Req() request: RequestWithUser,
    @UploadedFile() file: Express.Multer.File,
    @Body('name') nameOverride?: string,
    @Body('folderId') folderId?: string,
    @Body('versionOf') versionOf?: string,
  ) {
    if (!file || (!file.buffer?.length && !file.size)) {
      throw new BadRequestException('No file received. Send a multipart/form-data request with a "file" field.');
    }
    const name = nameOverride || file.originalname || 'unnamed';
    const buffer = file.buffer ?? await readFile(file.path);
    return this.cloudence.upload(this.requireUser(request), buffer, name, file.mimetype, folderId, versionOf);
  }

  @Post('upload-check')
  checkUploadDuplicate(@Req() request: RequestWithUser, @Body() body: { sha256?: unknown; size?: unknown },
    @Res({ passthrough: true }) response: Response) {
    response.setHeader('Cache-Control', 'private, no-store');
    return this.cloudence.checkUploadDuplicate(this.requireUser(request), body);
  }

  @Get()
  list(
    @Req() request: RequestWithUser,
    @Query('type') type?: string,
    @Query('types') types?: string,
    @Query('search') search?: string,
    @Query('sort') sort?: string,
    @Query('limit') limit?: string,
    @Query('section') section?: string,
    @Query('folder') folderId?: string,
    @Query('offset') offset?: string,
  ) {
    return this.cloudence.list(this.requireUser(request), {
      type,
      types,
      search,
      sort,
      limit: limit ? Number(limit) : undefined,
      section, folderId, offset: offset ? Number(offset) : undefined,
    });
  }

  @Get('shared-with-me')
  sharedWithMe(@Req() request: RequestWithUser, @Query('cursor') cursor?: string, @Query('folderCursor') folderCursor?: string, @Query('folder') folderId?: string) {
    const user = this.requireUser(request);
    return folderId ? this.cloudence.sharedFolderFiles(user, folderId, cursor) : this.cloudence.sharedWithMe(user, cursor, folderCursor);
  }

  @Patch('folders/:id/sharing')
  shareFolder(@Req() request: RequestWithUser, @Param('id') id: string, @Body() body: { users?: unknown }) {
    return this.cloudence.folders.share(this.requireUser(request), id, body.users);
  }

  @Post('folders')
  createFolder(@Req() request: RequestWithUser, @Body() body: { section?: string; name?: string }) {
    return this.cloudence.folders.save(this.requireUser(request), { section: body.section, name: body.name });
  }

  @Post('folders/move')
  bulkMove(@Req() request: RequestWithUser, @Body() body: { fileIds?: unknown; folderId?: unknown }) {
    return this.cloudence.folders.moveMany(this.requireUser(request), body.fileIds, body.folderId);
  }

  @Post('folders/cleanup')
  cleanupFolders(@Req() request: RequestWithUser) {
    return this.cloudence.folders.cleanup(this.requireUser(request));
  }

  @Patch('folders/:id')
  renameFolder(@Req() request: RequestWithUser, @Param('id') id: string, @Body() body: { name?: string; color?: unknown }) {
    return this.cloudence.folders.save(this.requireUser(request), { id, name: body.name, color: body.color });
  }

  @Delete('folders/:id')
  deleteFolder(@Req() request: RequestWithUser, @Param('id') id: string) {
    return this.cloudence.folders.save(this.requireUser(request), { id, remove: true });
  }

  @Patch(':id/folder')
  moveToFolder(@Req() request: RequestWithUser, @Param('id') id: string, @Body() body: { folderId?: string | null }) {
    return this.cloudence.folders.move(this.requireUser(request), id, body.folderId);
  }

  @Get('usage')
  usage(@Req() request: RequestWithUser) {
    return this.cloudence.usage(this.requireUser(request));
  }


  @Get('dashboard')
  dashboard(@Req() request: RequestWithUser) {
    return this.cloudence.dashboard(this.requireUser(request));
  }

  @Patch(':id')
  update(@Req() request: RequestWithUser, @Param('id') id: string, @Body() body: UpdateCloudenceFileInput) {
    return this.cloudence.update(this.requireUser(request), id, body);
  }

  @Get(':id/download')
  async download(
    @Req() request: RequestWithUser,
    @Param('id') id: string,
    @Query('json') json?: string,
    @Res() res?: Response,
    @Query('version') versionId?: string,
  ) {
    if (json === 'true') {
      const result = await this.cloudence.getDownloadUrl(this.requireUser(request), id, versionId);
      return res?.json(result);
    }
    return this.content(request, id, '1', undefined, res!, versionId);
  }

  @Get(':id/content')
  async content(
    @Req() request: RequestWithUser,
    @Param('id') id: string,
    @Query('download') download: string | undefined,
    @Query('preview') preview: string | undefined,
    @Res() response: Response,
    @Query('version') versionId?: string,
  ) {
    response.setHeader('Cache-Control', 'private, no-store, max-age=0');
    response.vary('Cookie, Authorization');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; frame-ancestors 'none'");
    const controller = new AbortController();
    const abort = () => controller.abort();
    response.once('close', abort);
    try {
      const { file, upstream } = await this.cloudence.openContent(this.requireUser(request), id, {
        range: request.headers.range, preview: preview === '1', signal: controller.signal, versionId,
      });
      response.status(upstream.status);
      for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
        const value = upstream.headers.get(name);
        if (name === 'content-length' && upstream.headers.has('content-encoding')) continue;
        if (value) response.setHeader(name, value);
      }
      // A top-level media document creates its own audio/video element. Keep its
      // origin for authenticated range requests, and permit only same-origin media.
      // Scripts, frames and all other subresources remain blocked.
      if (/^(?:video|audio)\//i.test(upstream.headers.get('content-type') || '')) {
        response.setHeader('Content-Security-Policy', "sandbox allow-same-origin; default-src 'none'; media-src 'self'; frame-ancestors 'none'");
      }
      const activeContent = /(?:html|svg|xml|javascript)/i.test(upstream.headers.get('content-type') || '');
      response.setHeader('Content-Disposition', `${download === '1' || activeContent ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(file.name).replace(/'/g, '%27')}`);
      if (request.method === 'HEAD' || !upstream.body || upstream.status === 416) {
        await upstream.body?.cancel();
        response.end();
        return;
      }
      await pipeline(Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream), response);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (response.headersSent) { response.destroy(error instanceof Error ? error : undefined); return; }
      throw error;
    } finally { response.removeListener('close', abort); }
  }

  @Get(':id/delivery')
  deliveryGrant(@Req() request: RequestWithUser, @Param('id') id: string, @Res() response: Response) {
    response.setHeader('Cache-Control', 'private, no-store, max-age=0');
    response.vary('Cookie, Authorization');
    const secret = request.headers['x-cloudence-delivery-secret'];
    assertDeliveryWorker(typeof secret === 'string' ? secret : undefined);
    return this.cloudence.getDeliveryGrant(this.requireUser(request), id, request.query.preview === '1', typeof request.query.version === 'string' ? request.query.version : undefined)
      .then((grant) => response.json(grant));
  }

  @Delete(':id')
  remove(@Req() request: RequestWithUser, @Param('id') id: string) {
    return this.cloudence.remove(this.requireUser(request), id);
  }

  @Delete(':id/access')
  leaveSharedFile(@Req() request: RequestWithUser, @Param('id') id: string) {
    return this.sharedAccess.leave(this.requireUser(request), id);
  }

  private requireUser(request: RequestWithUser) {
    if (!request.user) throw new UnauthorizedException('Authenticated user missing from request.');
    return request.user;
  }
}

