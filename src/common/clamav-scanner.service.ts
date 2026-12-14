import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { clamAvFailure, CLAMAV_SCAN_TIMEOUT_MS } from './clamav-failure';

const execFileAsync = promisify(execFile);

export class ClamAvUnavailableError extends ServiceUnavailableException {
  constructor(readonly errorCode?: string) {
    super('File scanning is temporarily unavailable. Please try again later.');
    this.name = 'ClamAvUnavailableError';
  }
}

@Injectable()
export class ClamAvScannerService {
  private readonly logger = new Logger(ClamAvScannerService.name);
  // Cloudence and submissions each register this provider. Share the slot across
  // every instance in this process so they cannot load two signature engines.
  private static activeScans = 0;
  private static readonly waitingScans: Array<() => void> = [];

  async scan(buffer: Buffer): Promise<boolean> {
    await this.acquireScanSlot();
    let scanDirectory: string | undefined;
    let executionStartedAt = Date.now();

    try {
      scanDirectory = await mkdtemp(join(tmpdir(), 'chefu-malware-scan-'));
      const scanPath = join(scanDirectory, 'upload');
      await writeFile(scanPath, buffer, { mode: 0o600 });
      executionStartedAt = Date.now();
      await this.executeScan(scanPath);
      return true;
    } catch (error) {
      const failure = clamAvFailure(error, Date.now() - executionStartedAt);
      if (failure.exitCode === '1' && !failure.signal && !failure.killed) return false;

      this.logger.error(JSON.stringify({
        event: 'clamav_scan_unavailable',
        ...failure,
        uploadBytes: buffer.length,
      }));
      throw new ClamAvUnavailableError(failure.errorCode);
    } finally {
      if (scanDirectory) {
        try {
          await rm(scanDirectory, { recursive: true, force: true });
        } catch (error) {
          this.logger.warn(JSON.stringify({
            event: 'clamav_temp_cleanup_failed',
            errorCode:
              typeof error === 'object' && error !== null && 'code' in error
                ? String(Reflect.get(error, 'code'))
                : 'unknown',
          }));
        }
      }
      this.releaseScanSlot();
    }
  }

  protected async executeScan(scanPath: string): Promise<void> {
    await execFileAsync(
      process.env.CLAMSCAN_PATH || '/usr/bin/clamscan',
      [
        '--no-summary', '--infected', '--alert-exceeds-max',
        '--max-filesize=250M', '--max-scansize=512M', '--max-recursion=16', '--max-files=10000',
        scanPath,
      ],
      { timeout: CLAMAV_SCAN_TIMEOUT_MS, maxBuffer: 1024 * 1024, windowsHide: true },
    );
  }

  private async acquireScanSlot() {
    if (ClamAvScannerService.activeScans === 0) {
      ClamAvScannerService.activeScans = 1;
      return;
    }
    await new Promise<void>((resolve) => ClamAvScannerService.waitingScans.push(resolve));
  }

  private releaseScanSlot() {
    const next = ClamAvScannerService.waitingScans.shift();
    if (next) next();
    else ClamAvScannerService.activeScans = 0;
  }
}
