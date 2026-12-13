import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { resendTopicKeys, resendTopicIds, topicSubscriptions } from './resend-topics';
import type { NotificationPreferences } from './notification-preferences';
import { setTimeout } from 'node:timers/promises';

type Contact = { id: string; email: string; unsubscribed: boolean };
type Topic = { id: string; subscription: 'opt_in' | 'opt_out' };

@Injectable()
export class ResendTopicsClient {
  private nextRequestAt = 0;

  async sync(email: string, preferences: NotificationPreferences, patch: Partial<NotificationPreferences>) {
    const path = `/contacts/${encodeURIComponent(email)}`;
    const contact = await this.request<Contact>('GET', path, undefined, true);
    if (!contact) {
      await this.request('POST', '/contacts', { email, unsubscribed: false, topics: topicSubscriptions(preferences) });
      return;
    }
    await this.request('PATCH', `${path}/topics`, topicSubscriptions(patch));
    if (contact.unsubscribed && resendTopicKeys.some(key => patch[key] === true)) {
      await this.request('PATCH', path, { unsubscribed: false });
    }
  }

  async readPreferences(email: string) {
    const path = `/contacts/${encodeURIComponent(email)}`;
    const contact = await this.request<Contact>('GET', path, undefined, true);
    if (!contact) return null;
    const topics: Topic[] = [];
    let cursor = '';
    for (let page = 0; page < 10; page++) {
      const result = await this.request<{ data: Topic[]; has_more: boolean }>(
        'GET', `${path}/topics?limit=100${cursor ? `&after=${encodeURIComponent(cursor)}` : ''}`,
      );
      if (!result || !Array.isArray(result.data)) throw new ServiceUnavailableException('Invalid Resend topics response.');
      topics.push(...result.data);
      if (!result.has_more) {
        return Object.fromEntries(resendTopicKeys.map(key => [key,
          !contact.unsubscribed && topics.some(topic => topic.id === resendTopicIds[key] && topic.subscription === 'opt_in'),
        ])) as Pick<NotificationPreferences, typeof resendTopicKeys[number]>;
      }
      const next = result.data.at(-1)?.id;
      if (!next || next === cursor) break;
      cursor = next;
    }
    throw new ServiceUnavailableException('Resend topics pagination did not finish.');
  }

  private async request<T = unknown>(method: string, path: string, body?: unknown, allowMissing = false): Promise<T | null> {
    const apiKey = process.env.RESEND_API_KEY?.trim();
    if (!apiKey) throw new ServiceUnavailableException('Resend subscription syncing is not configured.');
    const delay = Math.max(0, this.nextRequestAt - Date.now());
    this.nextRequestAt = Date.now() + delay + 550;
    if (delay) await setTimeout(delay);
    const response = await fetch(`https://api.resend.com${path}`, {
      method, signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (allowMissing && response.status === 404) return null;
    if (!response.ok) throw new ServiceUnavailableException(`Resend subscription request failed (${response.status}).`);
    return await response.json() as T;
  }
}
