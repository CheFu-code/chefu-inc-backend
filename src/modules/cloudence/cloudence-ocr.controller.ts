import { Body, CanActivate, Controller, ExecutionContext, Get, Header, HttpException, Injectable, Param, Post, Query, Req, UnauthorizedException, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { AuthGuard } from '../auth/auth.guard';
import type { AuthenticatedUser } from '../auth/authenticated-user';
import { RuntimeLimitService } from '../../common/runtime-limit.service';
import { CloudenceOcrService } from './cloudence-ocr.service';

type UserRequest = Request & { user?: AuthenticatedUser };
@Injectable()
export class CloudenceOcrGuard implements CanActivate {
  constructor(private readonly limits: RuntimeLimitService) {}
  async canActivate(context: ExecutionContext) {
    const { user } = context.switchToHttp().getRequest<UserRequest>();
    if (!user) throw new UnauthorizedException();
    if ((await this.limits.reserve({ collection: 'cloudence_ocr_limits', key: user.uid, limit: 90, windowMs: 60_000 })).limited) throw new HttpException('Content search is busy. Please try again in a minute.', 429);
    return true;
  }
}
@Controller('cloudence/content-search')
@UseGuards(AuthGuard, CloudenceOcrGuard)
export class CloudenceOcrController {
  constructor(private readonly ocr: CloudenceOcrService) {}
  private user(req: UserRequest) { if (!req.user) throw new UnauthorizedException(); return req.user; }
  @Post('search') @Header('Cache-Control', 'private, no-store')
  search(@Req() req: UserRequest, @Body() body: { query?: unknown; cursor?: string }) { return this.ocr.search(this.user(req), body?.query, body?.cursor); }
  @Get('candidates') @Header('Cache-Control', 'private, no-store')
  candidates(@Req() req: UserRequest, @Query('cursor') cursor?: string) { return this.ocr.candidates(this.user(req), cursor); }
  @Post('files/:id/claim') @Header('Cache-Control', 'private, no-store')
  claim(@Req() req: UserRequest, @Param('id') id: string, @Body() body: { language?: unknown }) { return this.ocr.claim(this.user(req), id, body?.language); }
  @Post('files/:id/result') @Header('Cache-Control', 'private, no-store')
  finish(@Req() req: UserRequest, @Param('id') id: string, @Body() body: Parameters<CloudenceOcrService['finish']>[2]) { return this.ocr.finish(this.user(req), id, body); }
}
