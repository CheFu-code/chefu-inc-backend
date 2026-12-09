import type { DocumentData } from 'firebase-admin/firestore';

export const PRO_OFFER_ID = 'pro-35-off-2026-12';
export const PRO_OFFER_TEMPLATE = 'cloudence-pro-35-off';
export const PRO_OFFER_END = Date.parse('2027-01-01T00:00:00+02:00');
export const PRO_OFFER_DELAY = 15 * 60_000;
export const PRO_OFFER_DELIVERIES = 'cloudence_pro_offer_emails';

export function signupTime(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (value && typeof (value as { toMillis?: unknown }).toMillis === 'function') {
    return (value as { toMillis(): number }).toMillis();
  }
  return typeof value === 'string' ? Date.parse(value) : NaN;
}

export function eligibleForProOffer(profile: DocumentData | undefined, now = Date.now()) {
  const metadata = profile?.metadata;
  const created = signupTime(profile?.createdAt);
  return now < PRO_OFFER_END && Number.isFinite(created) && created <= now - PRO_OFFER_DELAY
    && metadata?.registrationAppId === 'cloudence'
    && metadata.registrationClientId === 'cloudence-mobile'
    && metadata.registrationPlatform === 'mobile'
    && (metadata.registrationOs === 'android' || metadata.registrationSource === 'android')
    && profile?.accountStatus === 'active'
    && typeof profile?.uid === 'string' && profile.uid.length > 0;
}

const escapeText = (value: string) => value.replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]!);

export function proOfferPayload(email: string, name?: string) {
  return {
    from: 'Cloudence <notifications@chefu.co.za>',
    to: [email],
    subject: 'Save 35% on Cloudence Pro — 50 GB for your everyday files',
    template: {
      id: PRO_OFFER_TEMPLATE,
      variables: {
        CUSTOMER_NAME: escapeText(name?.trim().slice(0, 200) || 'there'),
        OFFER_URL: 'https://play.google.com/store/apps/details?id=za.co.chefu.cloudence',
        OFFER_TERMS: 'Offer ends on 31 December 2026 (South African time). Applies to Cloudence Pro (50 GB) on Android.',
        PREFERENCES_URL: 'https://myaccount.chefu.co.za/account?section=notifications',
        YEAR: '2026',
      },
    },
  };
}
