import { Module } from '@nestjs/common';
import { FirebaseAdminModule } from '../firebase-admin/firebase-admin.module';
import { AppMilestonesService } from './app-milestones.service';
import { AppMilestoneInterceptor } from './app-milestone.interceptor';

@Module({ imports: [FirebaseAdminModule], providers: [AppMilestonesService, AppMilestoneInterceptor],
    exports: [AppMilestonesService, AppMilestoneInterceptor] })
export class TrackingModule {}
