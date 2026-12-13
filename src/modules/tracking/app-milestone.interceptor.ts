import { applyDecorators, Inject, Injectable, Logger, SetMetadata, UseInterceptors,
    type CallHandler, type ExecutionContext, type NestInterceptor } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { mergeMap } from 'rxjs';
import { AppMilestonesService, type MilestoneApp, type MilestoneName } from './app-milestones.service';

const MILESTONE_METADATA = 'account-app-milestone';

@Injectable()
export class AppMilestoneInterceptor implements NestInterceptor {
    private readonly logger = new Logger(AppMilestoneInterceptor.name);
    constructor(
        @Inject(Reflector) private readonly reflector: Reflector,
        @Inject(AppMilestonesService) private readonly milestones: AppMilestonesService,
    ) {}

    intercept(context: ExecutionContext, next: CallHandler) {
        const metadata = this.reflector.get<{ appId: MilestoneApp; milestone: MilestoneName }>(MILESTONE_METADATA, context.getHandler());
        if (!metadata) return next.handle();
        return next.handle().pipe(mergeMap(async result => {
            try {
                await this.milestones.record(context.switchToHttp().getRequest().user, metadata.appId, metadata.milestone);
            } catch {
                this.logger.warn(`Milestone tracking failed for ${metadata.appId}/${metadata.milestone}.`);
            }
            return result;
        }));
    }
}

export function TrackAppMilestone(appId: MilestoneApp, milestone: MilestoneName) {
    return applyDecorators(SetMetadata(MILESTONE_METADATA, { appId, milestone }), UseInterceptors(AppMilestoneInterceptor));
}
