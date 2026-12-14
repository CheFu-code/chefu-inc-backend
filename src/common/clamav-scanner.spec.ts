import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import { Logger } from '@nestjs/common';
import { readFile, stat } from 'node:fs/promises';
import { clamAvFailure, CLAMAV_SCAN_TIMEOUT_MS } from './clamav-failure';
import { ClamAvScannerService, ClamAvUnavailableError } from './clamav-scanner.service';

class Scanner extends ClamAvScannerService {
  constructor(private readonly execute: (path: string) => Promise<void>) { super(); }
  protected executeScan(path: string) { return this.execute(path); }
}

void test('scanner diagnostics distinguish signal kills, timeout, missing binary and database failures without logging output', () => {
  const killed = clamAvFailure({ code: null, signal: 'SIGKILL', killed: false, stderr: 'private filename and secret content' }, 100);
  assert.equal(killed.errorCode, 'SIGKILL');
  assert.equal(killed.reason, 'process_killed');
  assert.equal(killed.timedOut, false);
  assert.ok(!JSON.stringify(killed).includes('private'));
  assert.equal(clamAvFailure({ code: null, killed: true, signal: 'SIGTERM' }, CLAMAV_SCAN_TIMEOUT_MS).reason, 'timeout');
  assert.equal(clamAvFailure({ code: 'ENOENT' }, 0).reason, 'scanner_missing');
  assert.equal(clamAvFailure({ code: 2, stderr: 'No supported database files found' }, 1).reason, 'database_unavailable');
});

void test('clean/detected/unavailable results retain fail-closed behavior and delete temporary copies', async t => {
  t.mock.method(Logger.prototype, 'error', () => undefined);
  const paths: string[] = [];
  const clean = new Scanner(async path => { paths.push(path); assert.equal((await readFile(path)).toString(), 'benign fixture'); });
  assert.equal(await clean.scan(Buffer.from('benign fixture')), true);
  const infected = new Scanner(async path => { paths.push(path); throw { code: 1 }; });
  assert.equal(await infected.scan(Buffer.from('fixture')), false);
  for (const failure of [{ code: null, signal: 'SIGKILL' }, { code: 'ENOENT' }, { code: 2 }, { code: 1, killed: true, signal: 'SIGTERM' }]) {
    const unavailable = new Scanner(async path => { paths.push(path); throw failure; });
    await assert.rejects(unavailable.scan(Buffer.from('fixture')), error => error instanceof ClamAvUnavailableError && error.getStatus() === 503);
  }
  for (const path of paths) await assert.rejects(stat(path), (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
});

void test('separate module providers share one scan slot and release it after a failed scan', async t => {
  t.mock.method(Logger.prototype, 'error', () => undefined);
  let release!: () => void;
  let firstStarted!: () => void;
  const started = new Promise<void>(resolve => { firstStarted = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const events: string[] = [];
  const first = new Scanner(async () => { events.push('first'); firstStarted(); await blocked; throw { code: null, signal: 'SIGKILL' }; });
  const second = new Scanner(async () => { events.push('second'); });
  const failed = assert.rejects(first.scan(Buffer.from('first')), ClamAvUnavailableError);
  await started;
  const succeeding = second.scan(Buffer.from('second'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, ['first']);
  release();
  await failed;
  assert.equal(await succeeding, true);
  assert.deepEqual(events, ['first', 'second']);
});
