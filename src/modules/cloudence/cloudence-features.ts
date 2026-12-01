export type CloudencePlan = 'free' | '50gb' | '100gb';
export function planFeatures(plan: CloudencePlan) {
  return { recoveryDays: plan === '100gb' ? 30 : plan === '50gb' ? 7 : 0,
    versionHistory: plan === '100gb', protectedLinks: plan === '100gb',
    batchBackgroundRemoval: plan === '100gb', advancedInsights: plan === '100gb' };
}
