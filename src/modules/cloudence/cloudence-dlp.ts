import { BadRequestException } from '@nestjs/common';

export const DLP_CHUNK_BYTES = 64 * 1024;
const OVERLAP_CHARACTERS = 4096;

const secretPatterns: Array<{ pattern: RegExp; message: string }> = [
  {
    pattern: /-----BEGIN[ A-Z0-9_-]*(?:PRIVATE KEY|RSA PRIVATE KEY|OPENSSH PRIVATE KEY|EC PRIVATE KEY)-----/i,
    message: 'Security alert: The file contains an unencrypted private key and was blocked by Data Loss Prevention (DLP).',
  },
  {
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
    message: 'Security alert: The file contains an AWS access key and was blocked by Data Loss Prevention (DLP).',
  },
  {
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[0-9a-zA-Z]{36}\b/,
    message: 'Security alert: The file contains a GitHub access token and was blocked by Data Loss Prevention (DLP).',
  },
  {
    pattern: /\bsk-[a-zA-Z0-9]{20,}\b|\bsk-proj-[a-zA-Z0-9_-]{40,}\b/,
    message: 'Security alert: The file contains an AI service secret key and was blocked by Data Loss Prevention (DLP).',
  },
];

export function assertNoSecretLeak(
  buffer: Buffer,
  name: string,
  contentType: string,
) {
  const extension = name.split('.').pop()?.toLowerCase() || '';
  const isTextual =
    contentType.startsWith('text/') ||
    contentType.includes('json') ||
    contentType.includes('xml') ||
    contentType.includes('yaml') ||
    contentType.includes('javascript') ||
    [
      'txt',
      'env',
      'json',
      'yml',
      'yaml',
      'xml',
      'conf',
      'config',
      'properties',
      'ini',
      'pem',
      'key',
      'crt',
    ].includes(extension);

  if (!isTextual) return;

  let carry = '';
  for (let offset = 0; offset < buffer.length; offset += DLP_CHUNK_BYTES) {
    const chunk = buffer
      .subarray(offset, Math.min(offset + DLP_CHUNK_BYTES, buffer.length))
      .toString('utf8');
    const sample = carry + chunk;
    const match = secretPatterns.find(({ pattern }) => pattern.test(sample));
    if (match) throw new BadRequestException(match.message);
    carry = sample.slice(-OVERLAP_CHARACTERS);
  }
}
