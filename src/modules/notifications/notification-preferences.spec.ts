import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeNotificationPreferences, sanitizePreferencePatch } from './notification-preferences';

test('security alerts remain enabled for existing opt-outs and attempted disable patches', () => {
  assert.equal(normalizeNotificationPreferences({ security: false }).security, true);
  assert.deepEqual(sanitizePreferencePatch({ security: false }), { security: true });
});

test('legacy marketing consent supplies individual defaults without overriding explicit choices', () => {
  const preferences = normalizeNotificationPreferences({ marketing: true, companyNews: false });
  assert.equal(preferences.promotions, true);
  assert.equal(preferences.companyNews, false);
  assert.equal(preferences.newsletters, true);
  assert.equal(normalizeNotificationPreferences(null).promotions, false);
});

test('individual marketing patches only accept booleans and preserve other choices', () => {
  const patch = sanitizePreferencePatch({ promotions: false, companyNews: true, newsletters: 'true', unknown: true });
  assert.deepEqual(patch, { promotions: false, companyNews: true });
  const preferences = normalizeNotificationPreferences({ marketing: true, ...patch });
  assert.equal(preferences.promotions, false);
  assert.equal(preferences.companyNews, true);
  assert.equal(preferences.newsletters, true);
});
