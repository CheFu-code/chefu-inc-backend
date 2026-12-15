import { serveProtectedLink } from './shared-links.mjs';
import { fetchMetadata } from './backend-metadata.mjs';

function secureHeaders(origin) {
  const headers = new Headers({
    'Cache-Control': 'private, no-store, max-age=0',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "sandbox; default-src 'none'; frame-ancestors 'none'",
    'Referrer-Policy': 'no-referrer',
    Vary: 'Origin, Cookie, Authorization',
  });
  if (origin) {
    headers.set('Access-Control-Allow-Origin', origin);
    headers.set('Access-Control-Allow-Credentials', 'true');
    headers.set('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges, Content-Disposition');
  }
  return headers;
}

export async function serveFile(request, env, fetchBackend = fetch) {
  const origin = request.headers.get('Origin');
  const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(value => value.trim()).filter(Boolean);
  const headers = secureHeaders(origin && allowed.includes(origin) ? origin : null);
  const reply = (status, message) => new Response(request.method === 'HEAD' ? null : message, { status, headers });
  if (origin && !allowed.includes(origin)) return reply(403, 'Origin is not allowed.');
  const url = new URL(request.url);
  const match = /^\/cloudence\/files\/([A-Za-z0-9_-]+)\/content$/.exec(url.pathname);
  if (!match) return reply(404, 'File was not found.');
  if (request.method === 'OPTIONS') {
    headers.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    headers.set('Access-Control-Allow-Headers', 'Authorization, Range, X-Chefu-App');
    return reply(204, null);
  }
  if (!['GET', 'HEAD'].includes(request.method)) {
    headers.set('Allow', 'GET, HEAD, OPTIONS');
    return reply(405, 'Method is not allowed.');
  }
  if (!env.DELIVERY_SECRET || env.DELIVERY_SECRET.length < 32 || !env.FILES) return reply(503, 'File delivery is unavailable.');
  const auth = request.headers.get('Authorization');
  const cookie = request.headers.get('Cookie');
  if (!auth && !cookie) return reply(401, 'Authentication is required.');
  const range = request.headers.get('Range');
  if (range && !/^bytes=(?:\d+-\d*|-\d+)$/.test(range)) return reply(400, 'Only a single byte range is supported.');

  try {
    // The fixed backend origin is configuration, never a request parameter or redirect.
    const backend = new URL(env.BACKEND_ORIGIN);
    if (backend.protocol !== 'https:' || backend.username || backend.password || backend.pathname !== '/' || backend.search || backend.hash) {
      return reply(503, 'File delivery is unavailable.');
    }
    const grantUrl = new URL(`/cloudence/files/${match[1]}/delivery`, backend);
    if (url.searchParams.get('preview') === '1') grantUrl.searchParams.set('preview', '1');
    if (url.searchParams.has('version')) grantUrl.searchParams.set('version', url.searchParams.get('version'));
    const authHeaders = new Headers({ 'X-Cloudence-Delivery-Secret': env.DELIVERY_SECRET });
    if (auth) authHeaders.set('Authorization', auth);
    if (cookie) authHeaders.set('Cookie', cookie);
    const appId = request.headers.get('X-Chefu-App');
    if (appId) authHeaders.set('X-Chefu-App', appId);
    const grantResponse = await fetchMetadata(grantUrl, {
      headers: authHeaders, redirect: 'manual', cache: 'no-store', signal: request.signal,
    }, request, fetchBackend);
    if (!grantResponse.ok) {
      return reply([401, 403, 404, 429].includes(grantResponse.status) ? grantResponse.status : 503, 'File access is unavailable.');
    }
    const grant = grantResponse.data;
    if (typeof grant.key !== 'string' || !grant.key.startsWith('cloudence/') || typeof grant.name !== 'string') {
      return reply(503, 'File delivery is unavailable.');
    }
    // No cache lookup, signed links, or stored grants: every GET/HEAD rechecks access.
    let object;
    try {
      object = request.method === 'HEAD'
        ? await env.FILES.head(grant.key)
        : await env.FILES.get(grant.key, range ? { range: request.headers } : undefined);
    } catch (error) {
      if (range && String(error?.message).endsWith('(10039)')) {
        const metadata = await env.FILES.head(grant.key);
        if (!metadata) return reply(404, 'File was not found.');
        headers.set('Content-Range', `bytes */${metadata.size}`);
        headers.set('Accept-Ranges', 'bytes');
        return reply(416, null);
      }
      throw error;
    }
    if (!object) return reply(404, 'File was not found.');
    const contentType = object.httpMetadata?.contentType || 'application/octet-stream';
    headers.set('Content-Type', contentType);
    // Native browser media viewers reload this URL for playback/seeking. Preserve
    // their origin and permit same-origin media without enabling uploaded scripts.
    if (/^(?:video|audio)\//i.test(contentType)) {
      headers.set('Content-Security-Policy', "sandbox allow-same-origin; default-src 'none'; media-src 'self'; frame-ancestors 'none'");
    }
    headers.set('Accept-Ranges', 'bytes');
    const attachment = url.searchParams.get('download') === '1' || /(?:html|svg|xml|javascript)/i.test(contentType);
    headers.set('Content-Disposition', `${attachment ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(grant.name).replace(/'/g, '%27')}`);
    let status = 200;
    if (request.method !== 'HEAD' && range && object.range) {
      const offset = object.range.offset ?? Math.max(0, object.size - object.range.suffix);
      const length = object.range.length ?? (object.range.suffix !== undefined ? Math.min(object.range.suffix, object.size) : object.size - offset);
      headers.set('Content-Range', `bytes ${offset}-${offset + length - 1}/${object.size}`);
      headers.set('Content-Length', String(length));
      status = 206;
    } else headers.set('Content-Length', String(object.size));
    return new Response(request.method === 'HEAD' ? null : object.body, { status, headers });
  } catch {
    // Do not log tokens, storage keys, backend response bodies, or secrets.
    return reply(503, 'File delivery is temporarily unavailable.');
  }
}

export default { fetch: (request, env) => new URL(request.url).pathname.startsWith('/s/')
  ? serveProtectedLink(request, env, serveFile) : serveFile(request, env) };
