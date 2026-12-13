import { BadRequestException, Controller, HttpCode, Inject, Post, Req, ServiceUnavailableException } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { randomUUID } from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';
import { normalizeNotificationPreferences } from './notification-preferences';
import { RESEND_SYNC_LEASE_MS, resendTopicKeys, topicSyncRef } from './resend-topics';
import { ResendTopicsClient } from './resend-topics-client';

type ContactEvent = { type?: string; data?: { email?: string } };

@Controller('notifications/resend')
export class ResendTopicsWebhook {
  constructor(
    @Inject(FirebaseAdminService) private readonly firebase: FirebaseAdminService,
    @Inject(ResendTopicsClient) private readonly client: ResendTopicsClient,
  ) {}

  @Post('webhook')
  @HttpCode(200)
  async handle(@Req() request: RawBodyRequest<Request>) {
    const secret = process.env.RESEND_WEBHOOK_SECRET?.trim();
    if (!secret) throw new ServiceUnavailableException('Resend webhook is not configured.');
    let event: ContactEvent;
    try {
      if (!request.rawBody) throw new Error('Missing raw body.');
      const { Webhook } = await import('svix');
      new Webhook(secret).verify(request.rawBody.toString('utf8'), {
        'svix-id': this.header(request, 'svix-id'),
        'svix-timestamp': this.header(request, 'svix-timestamp'),
        'svix-signature': this.header(request, 'svix-signature'),
      });
      event = JSON.parse(request.rawBody.toString('utf8')) as ContactEvent;
      if (!event || typeof event !== 'object') throw new Error('Invalid event.');
    } catch { throw new BadRequestException('Invalid Resend webhook signature.'); }
    if (!['contact.topics.updated', 'contact.updated'].includes(event.type || '')) return { received: true };
    const email = event.data?.email;
    if (typeof email !== 'string' || !email.includes('@') || email.includes('/') || email.length > 320) {
      throw new BadRequestException('Invalid contact email.');
    }
    await this.reconcile(email);
    return { received: true };
  }

  private async reconcile(email: string) {
    const db = this.firebase.db();
    const ref = topicSyncRef(db, email);
    const userRef = db.collection('users').doc(email);
    const token = randomUUID();
    const claimed = await db.runTransaction(async transaction => {
      const [job, user] = await Promise.all([transaction.get(ref), transaction.get(userRef)]);
      if (!user.exists) return false;
      if (job.data()?.pending || job.data()?.leaseUntil > Date.now()) {
        throw new ServiceUnavailableException('Subscription sync is in progress. Retry this webhook.');
      }
      transaction.set(ref, { leaseToken: token, leaseUntil: Date.now() + RESEND_SYNC_LEASE_MS }, { merge: true });
      return true;
    });
    if (!claimed) return;
    try {
      const preferences = await this.client.readPreferences(email);
      await db.runTransaction(async transaction => {
        const [job, user] = await Promise.all([transaction.get(ref), transaction.get(userRef)]);
        if (job.data()?.leaseToken !== token || job.data()?.pending) {
          throw new ServiceUnavailableException('Subscription changed during webhook processing. Retry this webhook.');
        }
        if (!user.exists || !preferences) return;
        const current = normalizeNotificationPreferences(user.data()?.emailPreferences);
        if (resendTopicKeys.some(key => current[key] !== preferences[key])) {
          transaction.set(userRef, { emailPreferences: { ...current, ...preferences },
            updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        }
      });
    } finally {
      await db.runTransaction(async transaction => {
        if ((await transaction.get(ref)).data()?.leaseToken === token) {
          transaction.set(ref, { leaseToken: FieldValue.delete(), leaseUntil: 0 }, { merge: true });
        }
      });
    }
  }

  private header(request: Request, name: string) {
    const value = request.headers[name];
    if (typeof value !== 'string') throw new Error('Missing signature header.');
    return value;
  }
}
