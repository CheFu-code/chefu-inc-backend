import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module";
import { UserManagementController } from "./user-management.controller";
import { UserManagementGuard } from "./user-management.guard";
import { UserManagementService } from "./user-management.service";
import { AppsModule } from '../apps/apps.module';
import { AppsController } from '../apps/apps.controller';
import { ManagementPerformanceInterceptor } from './management-performance';
import { EmailModule } from '../email/email.module';

@Module({
  imports: [AuthModule, AppsModule, EmailModule],
  controllers: [UserManagementController, AppsController],
  providers: [UserManagementGuard, UserManagementService, ManagementPerformanceInterceptor],
})
export class UserManagementModule {}
