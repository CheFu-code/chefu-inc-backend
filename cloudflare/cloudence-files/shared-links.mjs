import { fetchMetadata } from './backend-metadata.mjs';

const pattern = /^\/s\/([A-Za-z0-9_-]{43})(\/download)?$/;
const escape = value => value.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
const headers = () => new Headers({
  'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
});
function form(url, message = '') {
  const responseHeaders = headers(); responseHeaders.set('Content-Type', 'text/html; charset=utf-8');
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Cloudence private file</title>
  <style>body{font:16px system-ui;background:#f5f7fb;color:#17213b;padding:24px}main{max-width:400px;margin:12vh auto;background:white;padding:28px;border-radius:20px}h1{font-size:24px}label,input,button{display:block;width:100%;box-sizing:border-box}input,button{padding:14px;border-radius:10px;margin:12px 0;border:1px solid #ccd3df}button{background:#345de0;color:white;font-weight:600}p{line-height:1.5}</style>
  <main><h1>A file was shared with you</h1><p>Enter the password provided by the owner. Each unlock uses one download session, valid for up to 10 minutes.</p>
  <p role="alert">${escape(message)}</p><form method="post" action="${escape(url.pathname)}"><label for="password">File password</label>
  <input id="password" name="password" type="password" maxlength="128" required autocomplete="off"><button type="submit">Unlock and download</button></form></main></html>`, { headers: responseHeaders });
}
async function smallBody(request) {
  if (Number(request.headers.get('Content-Length')) > 2048) throw new Error('body');
  const reader = request.body?.getReader();
  if (!reader) return '';
  const chunks = []; let size = 0;
  for (;;) {
    const next = await reader.read(); if (next.done) break;
    size += next.value.byteLength;
    if (size > 2048) { await reader.cancel(); throw new Error('body'); }
    chunks.push(next.value);
  }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return new TextDecoder().decode(bytes);
}
export async function serveProtectedLink(request, env, serveFile, fetchBackend = fetch) {
  const url = new URL(request.url), match = pattern.exec(url.pathname);
  const reply = (status, message) => new Response(request.method === 'HEAD' ? null : message, { status, headers: headers() });
  if (!match) return reply(404, 'Link was not found.');
  if (!env.DELIVERY_SECRET || env.DELIVERY_SECRET.length < 32 || !env.FILES) return reply(503, 'File delivery is unavailable.');
  try {
    const backend = new URL(env.BACKEND_ORIGIN);
    if (backend.protocol !== 'https:' || backend.username || backend.password || backend.pathname !== '/' || backend.search || backend.hash) return reply(503, 'File delivery is unavailable.');
    const call = (action, body) => fetchMetadata(new URL(`/cloudence/public-links/${match[1]}/${action}`, backend), {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Cloudence-Delivery-Secret': env.DELIVERY_SECRET,
        'X-Cloudence-Client-IP': request.headers.get('CF-Connecting-IP') || 'unknown' },
      body: JSON.stringify(body), redirect: 'manual', cache: 'no-store', signal: request.signal,
    }, request, fetchBackend);
    if (!match[2]) {
      if (request.method === 'GET') return form(url);
      if (request.method !== 'POST') return reply(405, 'Method is not allowed.');
      if (request.headers.get('Origin') !== url.origin) return reply(403, 'Open the link and enter its password.');
      if (!request.headers.get('Content-Type')?.startsWith('application/x-www-form-urlencoded')) return reply(400, 'Invalid form.');
      const password = new URLSearchParams(await smallBody(request)).get('password');
      const response = await call('unlock', { password });
      if (!response.ok) {
        if (response.status === 429) return reply(429, 'Too many attempts. Please try again in a minute.');
        return form(url, 'The password is incorrect, or the link is no longer available.');
      }
      const { ticket } = response.data;
      if (!/^[A-Za-z0-9_-]{43}$/.test(ticket)) return reply(503, 'Download is unavailable.');
      const responseHeaders = headers();
      responseHeaders.set('Set-Cookie', `cloudence_link=${ticket}; Path=/s/${match[1]}/; Max-Age=600; HttpOnly; Secure; SameSite=Strict`);
      responseHeaders.set('Location', `/s/${match[1]}/download`);
      return new Response(null, { status: 303, headers: responseHeaders });
    }
    if (!['GET', 'HEAD'].includes(request.method)) return reply(405, 'Method is not allowed.');
    const range = request.headers.get('Range');
    if (range && !/^bytes=(?:\d+-\d*|-\d+)$/.test(range)) return reply(400, 'Only a single byte range is supported.');
    const ticket = /(?:^|;\s*)cloudence_link=([A-Za-z0-9_-]{43})(?:;|$)/.exec(request.headers.get('Cookie') || '')?.[1];
    if (!ticket) return reply(403, 'Open the shared link and enter its password first.');
    const response = await call('grant', { ticket });
    if (!response.ok) return reply([403, 404, 429].includes(response.status) ? response.status : 503, 'File access is unavailable.');
    const grant = response.data;
    if (grant.key) {
      const internalUrl = new URL('/cloudence/files/shared/content?download=1', url);
      const internalHeaders = new Headers(request.headers);
      internalHeaders.delete('Origin'); internalHeaders.delete('Cookie'); internalHeaders.set('Authorization', 'Shared download');
      // Reuse the same private R2 range/HEAD handling, with the freshly checked grant.
      return serveFile(new Request(internalUrl, { method: request.method, headers: internalHeaders, signal: request.signal }), env,
        async () => Response.json(grant));
    }
    if (typeof grant.upstream !== 'string' || typeof grant.name !== 'string') return reply(503, 'File delivery is unavailable.');
    const upstream = new URL(grant.upstream);
    if (upstream.protocol !== 'https:' || upstream.hostname !== 'res.cloudinary.com' || upstream.port || upstream.username || upstream.password) return reply(503, 'File delivery is unavailable.');
    const content = await fetchBackend(upstream, { method: request.method, headers: range ? { Range: range } : {}, redirect: 'manual', signal: request.signal });
    if (![200, 206, 416].includes(content.status)) { await content.body?.cancel(); return reply(503, 'File delivery is unavailable.'); }
    const responseHeaders = headers();
    responseHeaders.set('Content-Security-Policy', "sandbox; default-src 'none'; frame-ancestors 'none'");
    for (const name of ['Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges']) {
      if (content.headers.has(name)) responseHeaders.set(name, content.headers.get(name));
    }
    responseHeaders.set('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(grant.name).replace(/'/g, '%27')}`);
    return new Response(request.method === 'HEAD' ? null : content.body, { status: content.status, headers: responseHeaders });
  } catch { return reply(503, 'File delivery is temporarily unavailable.'); }
}
