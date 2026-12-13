import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { FirebaseAdminModule } from '../firebase-admin/firebase-admin.module';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';
import { ResendTopicsClient } from './resend-topics-client';
import { ResendTopicsWorker } from './resend-topics-worker';
import { ResendTopicsWebhook } from './resend-topics-webhook';

@Module({
  imports: [AuthModule, FirebaseAdminModule],
  controllers: [NotificationsController, ResendTopicsWebhook],
  providers: [NotificationsService, ResendTopicsClient, ResendTopicsWorker],
  exports: [NotificationsService],
})
export class NotificationsModule {}
