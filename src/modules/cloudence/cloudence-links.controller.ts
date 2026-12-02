import { Body, Controller, Delete, Get, Header, Param, Post, Req, UnauthorizedException, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { AuthGuard } from '../auth/auth.guard';
import type { AuthenticatedUser } from '../auth/authenticated-user';
import { CloudenceLinksService } from './cloudence-links.service';
import { assertDeliveryWorker } from './cloudence-delivery';

@Controller('cloudence/files/:id/links')
@UseGuards(AuthGuard)
export class CloudenceLinksController {
  constructor(private readonly links: CloudenceLinksService) {}
  private user(req: Request & { user?: AuthenticatedUser }) {
    if (!req.user) throw new UnauthorizedException(); return req.user;
  }
  @Get()
  @Header('Cache-Control', 'private, no-store')
  list(@Req() req: Request, @Param('id') id: string) { return this.links.list(this.user(req), id); }
  @Post()
  @Header('Cache-Control', 'private, no-store')
  create(@Req() req: Request, @Param('id') id: string, @Body() body: { password?: unknown; days?: unknown; maxDownloads?: unknown }) {
    return this.links.create(this.user(req), id, body);
  }
  @Delete(':link') revoke(@Req() req: Request, @Param('id') id: string, @Param('link') link: string) {
    return this.links.revoke(this.user(req), id, link);
  }
}
@Controller('cloudence/public-links')
export class CloudencePublicLinksController {
  constructor(private readonly links: CloudenceLinksService) {}
  private worker(req: Request) { assertDeliveryWorker(req.get('X-Cloudence-Delivery-Secret')); }
  @Post(':token/unlock')
  @Header('Cache-Control', 'private, no-store')
  unlock(@Req() req: Request, @Param('token') token: string, @Body() body: { password?: unknown }) {
    this.worker(req);
    return this.links.unlock(token, body?.password, req.get('X-Cloudence-Client-IP') || 'unknown');
  }
  @Post(':token/grant')
  @Header('Cache-Control', 'private, no-store')
  grant(@Req() req: Request, @Param('token') token: string, @Body() body: { ticket?: string }) {
    this.worker(req); return this.links.grant(token, body?.ticket || '');
  }
}
