import assert from 'node:assert/strict';
import test from 'node:test';
import { assertNoSecretLeak, DLP_CHUNK_BYTES } from './cloudence-dlp';

void test('DLP scans the full text buffer, not only its prefix', () => {
  const buffer = Buffer.concat([
    Buffer.alloc(1024 * 1024 + 128, 0x20),
    Buffer.from('AKIA1234567890ABCDEF'),
  ]);
  assert.throws(
    () => assertNoSecretLeak(buffer, 'notes.txt', 'text/plain'),
    /AWS access key/,
  );
});

void test('DLP detects credentials split across scan chunks', () => {
  const prefix = Buffer.alloc(DLP_CHUNK_BYTES - 2, 0x20);
  const buffer = Buffer.concat([
    prefix,
    Buffer.from('AKIA1234567890ABCDEF'),
  ]);
  assert.throws(
    () => assertNoSecretLeak(buffer, 'notes.txt', 'text/plain'),
    /AWS access key/,
  );
});

void test('DLP recognizes modern OpenAI project keys', () => {
  assert.throws(
    () =>
      assertNoSecretLeak(
        Buffer.from(`sk-proj-${'A'.repeat(48)}`),
        'settings.env',
        'text/plain',
      ),
    /AI service secret key/,
  );
});
