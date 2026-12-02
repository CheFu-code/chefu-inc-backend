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
  private activeScans = 0;
  private readonly waitingScans: Array<() => void> = [];

  async scan(buffer: Buffer): Promise<boolean> {
    await this.acquireScanSlot();
    let scanDirectory: string | undefined;

    try {
      scanDirectory = await mkdtemp(join(tmpdir(), 'chefu-malware-scan-'));
      const scanPath = join(scanDirectory, 'upload');
      await writeFile(scanPath, buffer, { mode: 0o600 });
      await execFileAsync(
        process.env.CLAMSCAN_PATH || '/usr/bin/clamscan',
        [
          '--no-summary',
          '--infected',
          '--alert-exceeds-max',
          '--max-filesize=250M',
          '--max-scansize=512M',
          '--max-recursion=16',
          '--max-files=10000',
          scanPath,
        ],
        { timeout: 120_000, maxBuffer: 1024 * 1024 },
      );
      return true;
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error
          ? String(Reflect.get(error, 'code'))
          : undefined;
      if (code === '1') return false;

      this.logger.error(JSON.stringify({
        event: 'clamav_scan_unavailable',
        errorCode: code || 'unknown',
      }));
      throw new ClamAvUnavailableError(code);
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

  private async acquireScanSlot() {
    if (this.activeScans === 0) {
      this.activeScans = 1;
      return;
    }
    await new Promise<void>((resolve) => this.waitingScans.push(resolve));
  }

  private releaseScanSlot() {
    const next = this.waitingScans.shift();
    if (next) next();
    else this.activeScans = 0;
  }
}
