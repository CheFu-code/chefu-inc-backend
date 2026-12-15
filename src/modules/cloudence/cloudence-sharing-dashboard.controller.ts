import { Controller, Get, Header, Query, Req, UnauthorizedException, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { AuthGuard } from '../auth/auth.guard';
import type { AuthenticatedUser } from '../auth/authenticated-user';
import { CloudenceSharingDashboardService } from './cloudence-sharing-dashboard.service';

@Controller('cloudence/sharing')
@UseGuards(AuthGuard)
export class CloudenceSharingDashboardController {
  constructor(private readonly dashboard: CloudenceSharingDashboardService) {}
  @Get('shared-by-me')
  @Header('Cache-Control', 'private, no-store')
  read(@Req() request: Request & { user?: AuthenticatedUser }, @Query('view') view?: string, @Query('cursor') cursor?: string) {
    if (!request.user) throw new UnauthorizedException();
    return this.dashboard.read(request.user, view, cursor);
  }
}
