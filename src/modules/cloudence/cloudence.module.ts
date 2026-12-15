import { Module } from "@nestjs/common";
import { TrackingModule } from '../tracking/tracking.module';
import { CloudflareR2StorageModule } from "../../common/cloudflare-r2-storage.module";
import { CloudinaryStorageModule } from "../../common/cloudinary-storage.module";
import { AuthModule } from "../auth/auth.module";
import { FirebaseAdminModule } from "../firebase-admin/firebase-admin.module";
import { CloudenceController } from "./cloudence.controller";
import { CloudenceService } from "./cloudence.service";
import { CloudenceUploadGuard } from "./cloudence-upload.guard";
import { CloudenceFoldersService } from "./cloudence-folders.service";
import { CloudenceSharedAccessService } from "./cloudence-shared-access.service";
import { CloudenceNotificationsController } from "./cloudence-notifications.controller";
import { CloudenceNotificationsService } from "./cloudence-notifications.service";
import { CloudenceBillingController } from "./cloudence-billing.controller";
import { CloudenceBillingService } from "./cloudence-billing.service";
import { GooglePlayPublisherService } from "./google-play-publisher.service";
import { GooglePlayRtdnController } from "./google-play-rtdn.controller";
import { StorageHealthController, StorageHealthService } from "./storage-health.controller";
import { ClamAvScannerService } from "../../common/clamav-scanner.service";
import { CloudenceRetentionService } from './cloudence-retention.service';
import { CloudenceVersionsService } from './cloudence-versions.service';
import { CloudenceLibraryController } from './cloudence-library.controller';
import { CloudenceInsightsController, CloudenceInsightsService } from './cloudence-insights.controller';
import { CloudenceUploadTempCleanup } from './cloudence-upload-temp';
import { CloudenceLinksService } from './cloudence-links.service';
import { CloudenceLinksController, CloudencePublicLinksController } from './cloudence-links.controller';
import { CloudenceReportCacheService } from './cloudence-report-cache.service';
import { CloudencePlanEmailService } from './cloudence-plan-email.service';
import { CloudenceStorageEmailService } from './cloudence-storage-email.service';
import { CloudenceOcrController, CloudenceOcrGuard } from './cloudence-ocr.controller';
import { CloudenceOcrService } from './cloudence-ocr.service';
import { CloudenceBookmarksController } from './cloudence-bookmarks.controller';
import { CloudenceBookmarksService } from './cloudence-bookmarks.service';
import { CloudenceArchivesController } from './cloudence-archives.controller';
import { CloudenceArchivesService } from './cloudence-archives.service';
import { CloudenceSharingDashboardService } from './cloudence-sharing-dashboard.service';
import { CloudenceSharingDashboardController } from './cloudence-sharing-dashboard.controller';

@Module({
  imports: [
    TrackingModule,
    AuthModule,
    FirebaseAdminModule,
    CloudinaryStorageModule,
    CloudflareR2StorageModule,
  ],
  controllers: [
    CloudenceSharingDashboardController,
    CloudenceBookmarksController,
    CloudenceArchivesController,
    CloudenceOcrController,
    CloudenceController,
    CloudenceNotificationsController,
    CloudenceBillingController,
    GooglePlayRtdnController,
    StorageHealthController,
    CloudenceLibraryController,
    CloudenceInsightsController,
    CloudenceLinksController,
    CloudencePublicLinksController,
  ],
  providers: [
    CloudenceSharingDashboardService,
    CloudenceBookmarksService,
    CloudenceArchivesService,
    CloudenceOcrService,
    CloudenceOcrGuard,
    CloudenceService,
    ClamAvScannerService,
    CloudenceUploadGuard,
    CloudenceFoldersService,
    CloudenceSharedAccessService,
    CloudenceNotificationsService,
    CloudenceBillingService,
    CloudencePlanEmailService,
    CloudenceStorageEmailService,
    GooglePlayPublisherService,
    StorageHealthService,
    CloudenceRetentionService,
    CloudenceVersionsService,
    CloudenceInsightsService,
    CloudenceUploadTempCleanup,
    CloudenceLinksService,
    CloudenceReportCacheService,
  ],
})
export class CloudenceModule {}
