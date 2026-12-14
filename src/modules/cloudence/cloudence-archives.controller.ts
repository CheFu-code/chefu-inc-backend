import { Body, Controller, Get, Post, Query, Req, Res, UnauthorizedException, UseGuards } from '@nestjs/common';
import { Request, Response } from 'express';
import { AuthGuard } from '../auth/auth.guard';
import { AuthenticatedUser } from '../auth/authenticated-user';
import { CloudenceArchivesService, ArchiveInput } from './cloudence-archives.service';

@Controller('cloudence/archives')
@UseGuards(AuthGuard)
export class CloudenceArchivesController {
  constructor(private readonly archives: CloudenceArchivesService) {}
  private user(request: Request & { user?: AuthenticatedUser }) {
    if (!request.user) throw new UnauthorizedException('Please sign in.');
    return request.user;
  }

  @Post('prepare')
  async prepare(@Req() request: Request, @Body() input: ArchiveInput, @Res() response: Response) {
    const manifest = await this.archives.prepare(this.user(request), input);
    const query = new URLSearchParams(input.folderId !== undefined
      ? { folder: String(input.folderId) } : { files: manifest.documents.map(file => file.id).join(',') });
    response.setHeader('Cache-Control', 'private, no-store');
    return response.json({ path: `/cloudence/archives/download?${query}`, name: manifest.name, files: manifest.documents.length, bytes: manifest.bytes });
  }

  @Get('download')
  async download(@Req() request: Request, @Res() response: Response, @Query('folder') folder?: string, @Query('files') files?: string) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    response.once('close', abort);
    try {
      const input: ArchiveInput = { ...(folder !== undefined ? { folderId: folder } : {}), ...(files !== undefined ? { fileIds: typeof files === 'string' ? files.split(',') : null } : {}) };
      await this.archives.stream(this.user(request), input, response, name => {
        response.setHeader('Content-Type', 'application/zip');
        response.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name).replace(/'/g, '%27')}`);
        response.setHeader('Cache-Control', 'private, no-store, no-transform');
        response.setHeader('X-Content-Type-Options', 'nosniff');
        response.setHeader('X-Accel-Buffering', 'no');
      }, controller.signal);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (response.headersSent) { response.destroy(error instanceof Error ? error : undefined); return; }
      throw error;
    } finally { response.removeListener('close', abort); }
  }
}
