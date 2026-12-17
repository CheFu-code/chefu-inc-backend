import type { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';
import { FieldValue } from 'firebase-admin/firestore';

// Called only on explicit security/access revocation, never on sign-in, refresh
// or browsing. Only live leaves need updates; rotated ancestors cannot mint.
export async function revokeOAuthRefreshTokens(firebase: FirebaseAdminService, input: {
  uid: string; appId?: string; reason: string;
}) {
  const db = firebase.db();
  let query = db.collection('oauth_refresh_tokens').where('uid', '==', input.uid)
    .where('usedAt', '==', null).where('revokedAt', '==', null);
  if (input.appId) query = query.where('appId', '==', input.appId);
  // Stay below transaction limits even for accounts with many devices. Query
  // again after each committed batch so a concurrently rotated leaf is covered.
  for (;;) {
    const count = await db.runTransaction(async transaction => {
      const snapshot = await transaction.get(query.limit(200));
      const now = Date.now();
      for (const doc of snapshot.docs) transaction.update(doc.ref, {
        revokedAt: now, revokedReason: input.reason, updatedAt: FieldValue.serverTimestamp(),
      });
      return snapshot.size;
    });
    if (count < 200) return;
  }
}
