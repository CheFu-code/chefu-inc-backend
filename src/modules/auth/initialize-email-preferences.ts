import type { DocumentReference, Firestore } from 'firebase-admin/firestore';
import { normalizeNotificationPreferences, notificationPreferenceKeys } from '../notifications/notification-preferences';

export async function initializeEmailPreferences(db: Firestore, userRef: DocumentReference) {
    await db.runTransaction(async transaction => {
        const snapshot = await transaction.get(userRef);
        const value = snapshot.data()?.emailPreferences;
        const stored = value && typeof value === 'object' && !Array.isArray(value)
            ? value as Record<string, unknown> : {};
        const normalized = normalizeNotificationPreferences(stored);
        const missing = Object.fromEntries(notificationPreferenceKeys
            .filter(key => key === 'security' ? stored[key] !== true : typeof stored[key] !== 'boolean')
            .map(key => [key, normalized[key]]));
        if (Object.keys(missing).length) {
            transaction.set(userRef, { emailPreferences: missing }, { merge: true });
        }
    });
}
