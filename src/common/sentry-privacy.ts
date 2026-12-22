import type { Breadcrumb, ErrorEvent, NodeOptions } from '@sentry/nestjs';
import { sanitizeUrlForAudit } from './security-audit';

// Keep error/stack/route metadata and the existing security audit events. Never
// collect credentials indirectly through HTTP, database results or local vars.
export const privateSentryData = {
  userInfo: false,
  cookies: false,
  httpHeaders: { request: false, response: false },
  httpBodies: [],
  urlQueryParams: false,
  graphQL: { document: false, variables: false },
  genAI: { inputs: false, outputs: false },
  databaseQueryData: false,
  stackFrameVariables: false,
  frameContextLines: 5,
} satisfies NonNullable<NodeOptions['dataCollection']>;

function telemetryUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 8192 ||
      (!value.startsWith('/') && !/^https?:\/\//i.test(value))) return undefined;
  try {
    const url = new URL(value, 'https://relative.invalid');
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
    const route = sanitizeUrlForAudit(url.pathname);
    return value.startsWith('/') ? route || undefined : `${url.origin}${route}`;
  } catch {
    return undefined;
  }
}

export function privateHttpBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb {
  if (breadcrumb.type !== 'http' && breadcrumb.category !== 'http' &&
      !breadcrumb.category?.startsWith('http.')) return breadcrumb;
  const { type, category, level, timestamp } = breadcrumb;
  const data = breadcrumb.data;
  return {
    type, category, level, timestamp,
    data: {
      url: telemetryUrl(data?.url),
      method: data?.method,
      status_code: data?.status_code,
    },
  };
}

// Defense in depth for normalized request URLs and already-added breadcrumbs.
// The SDK's name denylist alone does not cover state, nonce or code_verifier.
export function privateSentryEvent(event: ErrorEvent): ErrorEvent {
  if (event.request) {
    event.request = {
      method: event.request.method,
      url: telemetryUrl(event.request.url),
    };
  }
  if (event.breadcrumbs) event.breadcrumbs = event.breadcrumbs.map(privateHttpBreadcrumb);
  return event;
}

export const sentryPrivacyOptions = {
  dataCollection: privateSentryData,
  beforeBreadcrumb: privateHttpBreadcrumb,
  beforeSend: privateSentryEvent,
} satisfies Pick<NodeOptions, 'dataCollection' | 'beforeBreadcrumb' | 'beforeSend'>;
