import { BadRequestException, Body, Controller, Get, Put, Query, Req, UnauthorizedException, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { AuthGuard } from '../auth/auth.guard';
import { AuthenticatedUser } from '../auth/authenticated-user';
import { CloudenceBookmarksService } from './cloudence-bookmarks.service';

@Controller('cloudence/bookmarks')
@UseGuards(AuthGuard)
export class CloudenceBookmarksController {
  constructor(private readonly bookmarks: CloudenceBookmarksService) {}

  private user(request: Request & { user?: AuthenticatedUser }) {
    if (!request.user) throw new UnauthorizedException('Please sign in.');
    return request.user;
  }

  @Get()
  read(@Req() request: Request & { user?: AuthenticatedUser }) {
    return this.bookmarks.read(this.user(request));
  }

  @Put()
  set(@Req() request: Request & { user?: AuthenticatedUser }, @Body() body: { kind?: unknown; id?: unknown; enabled?: unknown }) {
    if (!body || Object.keys(body).some(key => !['kind', 'id', 'enabled'].includes(key))) throw new BadRequestException('Invalid bookmark update.');
    return this.bookmarks.set(this.user(request), body.kind, body.id, body.enabled);
  }

  @Get('files')
  files(@Req() request: Request & { user?: AuthenticatedUser }, @Query('offset') offset?: string) {
    return this.bookmarks.starredFiles(this.user(request), offset === undefined ? 0 : Number(offset));
  }
}
