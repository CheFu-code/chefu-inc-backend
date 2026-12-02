import { Controller, ForbiddenException, Get, Header, Injectable, Req, UnauthorizedException, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { AuthGuard } from '../auth/auth.guard';
import { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';
import { CloudenceBillingService } from './cloudence-billing.service';
import { COLLECTION } from './cloudence.constants';
import type { CloudenceFileDocument } from './cloudence.types';
import { countsTowardQuota } from './cloudence-quota';
import type { AuthenticatedUser } from '../auth/authenticated-user';
import { CloudenceReportCacheService } from './cloudence-report-cache.service';

export function analyzeInsights(files: CloudenceFileDocument[], truncated: boolean) {
  const active = files.filter(f => !f.isDeleted && !f.versionParentId);
  const retained = files.filter(f => f.isDeleted && countsTowardQuota(f));
  const sum = (items: CloudenceFileDocument[]) => items.reduce((total, f) => total + f.size, 0);
  const categories = ['image', 'document', 'video', 'audio', 'other'].map(type => {
    const items = active.filter(f => f.type === type);
    return { type, bytes: sum(items), count: items.length };
  });
  const versions = retained.filter(f => !!f.versionParentId), trash = retained.filter(f => !f.versionParentId);
  return { scannedAt: new Date().toISOString(), truncated, scannedFiles: files.length,
    activeBytes: sum(active), trashBytes: sum(trash), versionBytes: sum(versions),
    recentUploadBytes: sum(active.filter(f => Date.parse(f.createdAt) >= Date.now() - 30 * 86400000)),
    categories, largestFiles: [...active].sort((a, b) => b.size - a.size).slice(0, 10)
      .map(f => ({ id: f.id, name: f.name, size: f.size })),
    suggestions: [
      ...(trash.length ? [`Permanently deleting ${trash.length} deleted files can free ${sum(trash)} bytes.`] : []),
      ...(versions.length ? [`Review ${versions.length} retained versions to reclaim storage.`] : []),
      ...(active.some(f => f.size > 25 * 1024 ** 2) ? ['Review your largest files before removing originals.'] : []),
    ] };
}
@Injectable()
export class CloudenceInsightsService {
  constructor(private readonly firebase: FirebaseAdminService, private readonly billing: CloudenceBillingService,
    private readonly reports: CloudenceReportCacheService) {}
  async scan(user: AuthenticatedUser) {
    if ((await this.billing.getEntitlement(user.uid)).plan !== '100gb') throw new ForbiddenException('Detailed storage insights require Pro Plus.');
    return this.reports.load(user.uid, async () => {
      const snapshot = await this.firebase.db().collection(COLLECTION).where('ownerId', '==', user.uid)
        .select('name', 'size', 'type', 'createdAt', 'isDeleted', 'retained', 'versionParentId', 'storageDeletionStatus').limit(5001).get();
      return analyzeInsights(snapshot.docs.slice(0, 5000).map(doc => ({ ...doc.data(), id: doc.id } as CloudenceFileDocument)), snapshot.size > 5000);
    });
  }
}
@Controller('cloudence/storage-insights')
@UseGuards(AuthGuard)
export class CloudenceInsightsController {
  constructor(private readonly insights: CloudenceInsightsService) {}
  @Get()
  @Header('Cache-Control', 'private, no-store')
  scan(@Req() req: Request & { user?: AuthenticatedUser }) {
    if (!req.user) throw new UnauthorizedException();
    return this.insights.scan(req.user);
  }
}
