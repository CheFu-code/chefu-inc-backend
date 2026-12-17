import { BadRequestException, Injectable, UnauthorizedException } from '@nestjs/common';
import { revokeOAuthRefreshTokens } from './oauth-revocation';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import * as crypto from 'crypto';

import { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';

export const ACCOUNT_SECURITY_ACTIVITY_TYPES = [
  'password_changed',
  'password_reset_email_sent',
  'passkey_registered',
  'passkey_deleted',
  'mfa_enabled',
  'mfa_disabled',
  'recovery_codes_generated',
  'recovery_code_used',
  'verification_email_sent',
  'email_verified',
  'signed_in',
  'signed_out',
  'sessions_revoked',
] as const;

export type AccountSecurityActivityType =
  (typeof ACCOUNT_SECURITY_ACTIVITY_TYPES)[number];

const ACCOUNT_ACTIVITY_LABELS: Record<AccountSecurityActivityType, string> = {
  password_changed: 'Password changed',
  password_reset_email_sent: 'Password reset email sent',
  passkey_registered: 'Passkey added',
  passkey_deleted: 'Passkey removed',
  mfa_enabled: 'Two-factor authentication enabled',
  mfa_disabled: 'Two-factor authentication disabled',
  recovery_codes_generated: 'Recovery codes generated',
  recovery_code_used: 'Recovery code used',
  verification_email_sent: 'Verification email sent',
  email_verified: 'Email address verified',
  signed_in: 'Signed in',
  signed_out: 'Signed out',
  sessions_revoked: 'All sessions signed out',
};

type SubjectRevocationInput = {
  uid?: string;
  email?: string;
  reason?: string;
  actor?: string;
  ipHash?: string;
};

type TokenRevocationSubject = {
  sub: string;
  email?: string;
  iat?: number;
  jti?: string;
  app?: string;
  auth_time?: number;
};

@Injectable()
export class SecurityEventsService {
  constructor(private readonly firebaseAdmin: FirebaseAdminService) {}

  async recordAccountActivity(input: {
    uid: string;
    email: string;
    eventType: AccountSecurityActivityType;
    deviceName?: string;
  }) {
    const email = input.email.trim().toLowerCase();
    const eventId = crypto.randomUUID();
    const userRef = this.firebaseAdmin.db().collection('users').doc(email);
    const event = {
        createdAt: Timestamp.now(),
        eventId,
        eventType: input.eventType,
        ...(input.deviceName ? { deviceName: input.deviceName.slice(0, 100) } : {}),
        uidHash: this.hash(input.uid),
    };

    await this.firebaseAdmin.db().runTransaction(async transaction => {
      const snapshot = await transaction.get(userRef);
      const existing = snapshot.data()?.recentSecurityActivity;
      const activities = Array.isArray(existing) ? existing : [];
      transaction.set(
        userRef,
        { recentSecurityActivity: [event, ...activities].slice(0, 20) },
        { merge: true },
      );
    });

    return { eventId };
  }

  async listAccountActivity(email: string, uid: string) {
    const snapshot = await this.firebaseAdmin
      .db()
      .collection('users')
      .doc(email.trim().toLowerCase())
      .get();
    const events = snapshot.data()?.recentSecurityActivity;
    if (!Array.isArray(events)) return [];

    return events.flatMap((data: Record<string, unknown>) => {
      if (
        typeof data.eventType !== 'string' ||
        !ACCOUNT_SECURITY_ACTIVITY_TYPES.includes(
          data.eventType as AccountSecurityActivityType,
        ) ||
        data.uidHash !== this.hash(uid)
      ) {
        return [];
      }

      const eventType = data.eventType as AccountSecurityActivityType;
      return [{
        eventId: typeof data.eventId === 'string' ? data.eventId : '',
        eventType,
        label: ACCOUNT_ACTIVITY_LABELS[eventType],
        deviceName: typeof data.deviceName === 'string' ? data.deviceName : null,
        createdAt: this.timestampToIso(data.createdAt),
      }];
    });
  }

  async publishSubjectRevocation(input: SubjectRevocationInput) {
    if ((!input.uid || !input.email) && (input.uid || input.email)) {
      const user = input.uid ? await this.firebaseAdmin.auth().getUser(input.uid)
        : await this.firebaseAdmin.auth().getUserByEmail(input.email!);
      input = { ...input, uid: user.uid, email: user.email };
    }
    const subject = input.uid;
    if (!subject) {
      throw new BadRequestException('uid or email is required for subject revocation');
    }

    const nowSeconds = Math.floor(Date.now() / 1000);
    const reason = input.reason || 'session_revoked';
    const db = this.firebaseAdmin.db();
    const eventId = crypto.randomUUID();

    const boundary = db.batch();
    boundary.set(db.collection('security_subject_revocations').doc(subject),
      {
        actor: input.actor || 'system',
        email: input.email?.toLowerCase() || null,
        ipHash: input.ipHash || null,
        reason,
        revokedAfter: nowSeconds,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
    // Atomic boundaries reuse the profile read during code exchange and the
    // existing subject lookup during access checks. No new normal-path reads.
    if (input.email) boundary.set(db.collection('users').doc(input.email.toLowerCase()), {
      oauthRevokedAfter: nowSeconds,
    }, { merge: true });
    await boundary.commit();
    await revokeOAuthRefreshTokens(this.firebaseAdmin, { uid: subject, reason });

    await db.collection('security_events').doc(eventId).set({
      createdAt: FieldValue.serverTimestamp(),
      eventId,
      eventType: 'https://schemas.openid.net/secevent/caep/event-type/session-revoked',
      reason,
      severity: 'high',
      subject,
      subjectEmailHash: input.email ? this.hash(input.email.toLowerCase()) : null,
      subjectUidHash: input.uid ? this.hash(input.uid) : null,
    });

    return { eventId, revokedAfter: nowSeconds, subject };
  }

  async revokeAppAccess(uid: string, appId: string) {
    // Firebase uses one shared cookie for all apps. Invalidating that cookie
    // closes the signed-metadata fast path without a new read on every request.
    await this.firebaseAdmin.auth().revokeRefreshTokens(uid);
    await this.firebaseAdmin.db().collection('security_subject_revocations').doc(uid).set({
      appRevokedAfter: { [appId]: Math.floor(Date.now() / 1000) },
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    await revokeOAuthRefreshTokens(this.firebaseAdmin, { uid, appId, reason: 'app_access_revoked' });
  }

  async assertTokenNotRevoked(token: TokenRevocationSubject) {
    const subject = token.sub || token.email?.toLowerCase();
    if (!subject) {
      return;
    }

    const snapshot = await this.firebaseAdmin
      .db()
      .collection('security_subject_revocations')
      .doc(subject)
      .get();

    if (!snapshot.exists) {
      return;
    }

    const data = snapshot.data() as { revokedAfter?: number; reason?: string; appRevokedAfter?: Record<string, number> } | undefined;
    const revokedAfter = Math.max(Number(data?.revokedAfter || 0), Number(token.app ? data?.appRevokedAfter?.[token.app] || 0 : 0));
    // Rotation/delegation must not turn an old authentication into a new one.
    // Explicit zero marks legacy refresh credentials without primary auth time.
    const issuedAt = Number(token.auth_time ?? token.iat ?? 0);

    if (revokedAfter > 0 && issuedAt <= revokedAfter) {
      throw new UnauthorizedException(data?.reason || 'token revoked by security event');
    }
  }

  async recordHoneytokenUse(input: {
    fingerprint?: string;
    ipHash?: string;
    route?: string;
    tokenHash: string;
    userAgentHash?: string;
  }) {
    const eventId = crypto.randomUUID();

    await this.firebaseAdmin.db().collection('security_events').doc(eventId).set({
      createdAt: FieldValue.serverTimestamp(),
      eventId,
      eventType: 'urn:chefu:security-event:honeytoken-used',
      fingerprint: input.fingerprint || null,
      ipHash: input.ipHash || null,
      route: input.route || null,
      severity: 'critical',
      tokenHash: input.tokenHash,
      userAgentHash: input.userAgentHash || null,
    });

    return { eventId };
  }

  hash(value: string) {
    return crypto.createHash('sha256').update(value).digest('hex');
  }

  private timestampToIso(value: unknown) {
    if (
      value &&
      typeof value === 'object' &&
      'toDate' in value &&
      typeof (value as { toDate?: unknown }).toDate === 'function'
    ) {
      return (value as { toDate: () => Date }).toDate().toISOString();
    }
    return null;
  }
}
