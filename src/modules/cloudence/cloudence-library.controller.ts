import { Controller, Delete, ForbiddenException, Get, Header, Param, Post, Query, Req, UnauthorizedException, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { AuthGuard } from '../auth/auth.guard';
import type { AuthenticatedUser } from '../auth/authenticated-user';
import { CloudenceRetentionService } from './cloudence-retention.service';
import { CloudenceVersionsService } from './cloudence-versions.service';
import { CloudenceService } from './cloudence.service';
import { CloudenceBillingService } from './cloudence-billing.service';

@Controller('cloudence/library')
@UseGuards(AuthGuard)
export class CloudenceLibraryController {
  constructor(private readonly retention: CloudenceRetentionService, private readonly versions: CloudenceVersionsService,
    private readonly files: CloudenceService, private readonly billing: CloudenceBillingService) {}
  private user(req: Request & { user?: AuthenticatedUser }) {
    if (!req.user) throw new UnauthorizedException();
    return req.user;
  }
  @Post('batch-background-removal/authorize')
  async batch(@Req() req: Request) {
    if ((await this.billing.getEntitlement(this.user(req).uid)).plan !== '100gb') throw new ForbiddenException('Batch background removal requires Pro Plus.');
    return { allowed: true, maxImages: 20 };
  }
  @Get('trash')
  @Header('Cache-Control', 'private, no-store')
  list(@Req() req: Request, @Query('cursor') cursor?: string) { return this.retention.list(this.user(req), cursor); }
  @Post('trash/:id/restore') async restore(@Req() req: Request, @Param('id') id: string) {
    const user = this.user(req), result = await this.retention.restore(user, id);
    this.files.invalidateQuotaCache(user.uid); return result;
  }
  @Delete('trash/:id') async purge(@Req() req: Request, @Param('id') id: string) {
    const user = this.user(req), result = await this.retention.purge(id, user.uid);
    this.files.invalidateQuotaCache(user.uid); return result;
  }
  @Get('files/:id/versions')
  @Header('Cache-Control', 'private, no-store')
  history(@Req() req: Request, @Param('id') id: string) {
    return this.versions.list(this.user(req), id);
  }
  @Post('files/:id/versions/:version/restore') restoreVersion(@Req() req: Request, @Param('id') id: string, @Param('version') version: string) {
    return this.versions.restore(this.user(req), id, version);
  }
  @Delete('files/:id/versions/:version') async removeVersion(@Req() req: Request, @Param('id') id: string, @Param('version') version: string) {
    const user = this.user(req), result = await this.versions.remove(user, id, version);
    this.files.invalidateQuotaCache(user.uid); return result;
  }
}
