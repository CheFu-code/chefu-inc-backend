export const CLAMAV_SCAN_TIMEOUT_MS = 120_000;

/** Log operational fields only; scanner output can contain uploaded content/paths. */
export function clamAvFailure(error: unknown, elapsedMs: number) {
  const value = error !== null && typeof error === 'object' ? error as Record<string, unknown> : {};
  const exitCode = typeof value.code === 'number' || typeof value.code === 'string' ? String(value.code) : null;
  const signal = typeof value.signal === 'string' && /^SIG[A-Z0-9]+$/.test(value.signal) ? value.signal : null;
  const killed = value.killed === true;
  const timedOut = killed && signal === 'SIGTERM' && elapsedMs >= CLAMAV_SCAN_TIMEOUT_MS;
  const stderr = typeof value.stderr === 'string' ? value.stderr : '';
  const reason = timedOut ? 'timeout'
    : signal === 'SIGKILL' ? 'process_killed'
    : exitCode === 'ENOENT' ? 'scanner_missing'
    : exitCode === 'EACCES' ? 'permission_denied'
    : exitCode === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'output_limit'
    : /cannot allocate memory|out of memory|bad_alloc/i.test(stderr) ? 'out_of_memory'
    : /no supported database|can.t (?:open|load).*database|cli_loaddbdir/i.test(stderr) ? 'database_unavailable'
    : signal ? 'process_terminated' : 'scan_failed';
  return { errorCode: exitCode || signal || 'unknown', exitCode, signal, killed, timedOut, reason, elapsedMs };
}
