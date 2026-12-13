import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeAcquisition, saveRegistrationAcquisition } from './registration-acquisition';
import { normalizeRegistrationMetadata } from './registration-metadata';
import { topicFixture } from '../notifications/resend-topics.testing';

void test('acquisition accepts bounded campaign fields and strips unsupported attributes', () => {
    assert.deepEqual(normalizeRegistrationMetadata({ acquisition: {
        source: 'newsletter', medium: 'email', campaign: 'app-discovery',
        referrerDomain: 'example.com', url: 'https://example.com/?token=private', roles: ['admin'],
    } })?.acquisition, { source: 'newsletter', medium: 'email', campaign: 'app-discovery', referrerDomain: 'example.com' });
    assert.equal(normalizeAcquisition({ referrerDomain: 'example.com' })?.source, 'referral');
    assert.equal(normalizeAcquisition({})?.source, 'direct');
    for (const input of [null, [], 'source', { source: 'a'.repeat(101) },
        { source: '<script>' }, { referrerDomain: 'https://example.com/path?token=secret' }, { medium: false }]) {
        assert.throws(() => normalizeAcquisition(input));
    }
});

void test('registration acquisition is saved once and later requests cannot overwrite it', async () => {
    const fixture = topicFixture();
    const ref = fixture.db.collection('users').doc(fixture.email);
    await saveRegistrationAcquisition(fixture.db, ref, { source: 'instagram', campaign: 'launch' });
    await saveRegistrationAcquisition(fixture.db, ref, { source: 'other' });
    assert.equal(fixture.rows.get(ref.path).acquisition.source, 'instagram');
    assert.equal(fixture.rows.get(ref.path).acquisition.recordedAt, 'server-time');
    assert.equal(fixture.writes(), 1);
    await saveRegistrationAcquisition(fixture.db, fixture.db.collection('users').doc('missing'), { source: 'direct' });
    assert.equal(fixture.writes(), 1);
});
