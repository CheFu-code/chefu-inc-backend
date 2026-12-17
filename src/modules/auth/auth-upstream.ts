import { ServiceUnavailableException } from '@nestjs/common';

// No automatic retries: an ambiguous auth mutation must not be issued twice.
export async function authUpstreamFetch(input: string, init: RequestInit) {
  const deadline = AbortSignal.timeout(12_000);
  try {
    return await fetch(input, { ...init, signal: init.signal ? AbortSignal.any([init.signal, deadline]) : deadline });
  } catch {
    throw new ServiceUnavailableException('Authentication service is temporarily unavailable. Please try again.');
  }
}
