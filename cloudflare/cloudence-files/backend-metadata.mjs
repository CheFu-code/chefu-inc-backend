/** Only small access grants belong on this path; file bodies stream separately. */
export async function fetchMetadata(url, init, request, fetchBackend = fetch, timeoutMs = 10_000) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (request.signal.aborted) abort();
  else request.signal.addEventListener('abort', abort, { once: true });
  const timeout = setTimeout(abort, timeoutMs);
  try {
    const response = await fetchBackend(url, { ...init, signal: controller.signal });
    if (!response.ok) { await response.body?.cancel(); return { ok: false, status: response.status }; }
    const reader = response.body?.getReader();
    if (!reader) throw Error('Missing access metadata.');
    const chunks = []; let size = 0;
    for (;;) {
      const result = await reader.read(); if (result.done) break;
      size += result.value.byteLength;
      if (size > 8192) { await reader.cancel(); throw Error('Access metadata exceeds its limit.'); }
      chunks.push(result.value);
    }
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return { ok: true, status: response.status, data: JSON.parse(new TextDecoder().decode(bytes)) };
  } finally {
    clearTimeout(timeout);
    request.signal.removeEventListener('abort', abort);
  }
}
