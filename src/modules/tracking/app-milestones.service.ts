import { Inject, Injectable } from '@nestjs/common';
import { FieldValue } from 'firebase-admin/firestore';
import type { AuthenticatedUser } from '../auth/authenticated-user';
import { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';

export const appMilestones = {
    cloudence: ['firstFileUploaded'],
    liftwise: ['firstWorkoutCompleted'],
    shopyethu: ['firstProductCreated', 'firstOrderPlaced'],
} as const;
export type MilestoneApp = keyof typeof appMilestones;
export type MilestoneName = typeof appMilestones[MilestoneApp][number];

@Injectable()
export class AppMilestonesService {
    constructor(@Inject(FirebaseAdminService) private readonly firebase: FirebaseAdminService) {}

    async record(user: Pick<AuthenticatedUser, 'uid' | 'email'> | undefined, appId: MilestoneApp, milestone: MilestoneName) {
        if (!user?.uid || !user.email || user.email.includes('/')
            || !(appMilestones[appId] as readonly string[] | undefined)?.includes(milestone)) return false;
        const userRef = this.firebase.db().collection('users').doc(user.email.trim().toLowerCase());
        const appRef = userRef.collection('appProfiles').doc(appId);
        return this.firebase.db().runTransaction(async transaction => {
            const [account, app] = await Promise.all([transaction.get(userRef), transaction.get(appRef)]);
            if (!account.exists || account.data()?.uid !== user.uid || account.data()?.accountStatus === 'deleted') return false;
            const data = app.data();
            if (data?.milestones?.[milestone]) return false;
            const now = FieldValue.serverTimestamp();
            transaction.set(appRef, {
                appId, milestones: { [milestone]: now },
                ...(!data?.activatedAt ? { activatedAt: now, activationMilestone: milestone } : {}),
            }, { merge: true });
            return true;
        });
    }
}
