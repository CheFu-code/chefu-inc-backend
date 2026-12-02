import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ConfigurationError,
  validateBackendEnv,
  validateFirebaseAdminEnv,
  validateCloudinaryEnv,
  validateCloudflareR2Env,
  validateGooglePlayBillingEnv,
  validatePayFastEnv,
  validateResendEnv,
  validateGeminiEnv,
  assertCloudinaryConfigured,
  assertResendConfigured,
  assertGeminiConfigured,
  assertPayFastConfigured,
} from './env';

const VALID_DEV_ENV: NodeJS.ProcessEnv = {
  NODE_ENV: 'development',
  FIREBASE_PROJECT_ID: 'chefu-test-project',
  FIREBASE_CLIENT_EMAIL: 'test@chefu-test-project.iam.gserviceaccount.com',
  FIREBASE_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\nMIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQC6\n-----END PRIVATE KEY-----',
};

const VALID_PROD_ENV: NodeJS.ProcessEnv = {
  NODE_ENV: 'production',
  FRONTEND_ORIGINS: 'https://chefu.co.za,https://myaccount.chefu.co.za',
  AUTH_SESSION_SECRET: 'a_very_long_secure_session_secret_for_signing_tokens_1234567890',
  CHEFU_ACCOUNT_URL: 'https://myaccount.chefu.co.za',
  OAUTH_ISSUER: 'https://api.chefu.co.za',
  OAUTH_KEY_ID: 'chefu-oauth-prod-key-2026',
  OAUTH_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\nMIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQC6\n-----END PRIVATE KEY-----',
  FIREBASE_PROJECT_ID: 'chefu-prod-project',
  FIREBASE_CLIENT_EMAIL: 'prod@chefu-prod-project.iam.gserviceaccount.com',
  FIREBASE_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\nMIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQC6\n-----END PRIVATE KEY-----',
  CLOUDFLARE_R2_ACCOUNT_ID: 'test-account',
  CLOUDFLARE_R2_BUCKET: 'private-cloudence',
  CLOUDFLARE_R2_ACCESS_KEY_ID: 'test-r2-key',
  CLOUDFLARE_R2_SECRET_ACCESS_KEY: 'test-r2-secret',
  RUNTIME_LIMIT_STORE: 'redis',
  RUNTIME_LIMIT_REDIS_URL: 'rediss://runtime-limits.example:6379',
};

void test('validateBackendEnv passes when all required development variables are provided', () => {
  const result = validateBackendEnv(VALID_DEV_ENV);
  assert.equal(result.isValid, true);
  assert.equal(result.allMissing.length, 0);
  assert.equal(result.error, undefined);
});

void test('validateBackendEnv passes when all required production variables are provided', () => {
  const result = validateBackendEnv(VALID_PROD_ENV);
  assert.equal(result.isValid, true);
  assert.equal(result.allMissing.length, 0);
  assert.equal(result.error, undefined);
});

void test('production runtime limits can reuse the existing Redis connection config', () => {
  const result = validateBackendEnv({
    ...VALID_PROD_ENV,
    RUNTIME_LIMIT_STORE: undefined,
    RUNTIME_LIMIT_REDIS_URL: undefined,
    REDIS_URL: 'rediss://runtime-limits.example:6379',
  });
  assert.equal(result.isValid, true);
});

void test('validateBackendEnv rejects process-local production runtime limits', () => {
  const invalidEnv: NodeJS.ProcessEnv = {
    ...VALID_PROD_ENV,
    RUNTIME_LIMIT_STORE: 'memory',
    RUNTIME_LIMIT_REDIS_URL: '',
  };
  const result = validateBackendEnv(invalidEnv);
  assert.equal(result.isValid, false);
  assert.ok(result.allMissing.includes('RUNTIME_LIMIT_STORE'));
});

void test('validateBackendEnv supports FIREBASE_SERVICE_ACCOUNT alternative in production', () => {
  const customEnv: NodeJS.ProcessEnv = {
    ...VALID_PROD_ENV,
    FIREBASE_PROJECT_ID: '',
    FIREBASE_CLIENT_EMAIL: '',
    FIREBASE_PRIVATE_KEY: '',
    FIREBASE_SERVICE_ACCOUNT: JSON.stringify({
      project_id: 'chefu-prod-project',
      client_email: 'prod@chefu-prod-project.iam.gserviceaccount.com',
      private_key: '-----BEGIN PRIVATE KEY-----\nMIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQC6\n-----END PRIVATE KEY-----',
    }),
  };
  const result = validateBackendEnv(customEnv);
  assert.equal(result.isValid, true);
  assert.equal(result.allMissing.length, 0);
});

void test('validateBackendEnv fails clearly when a single variable is missing', () => {
  const invalidEnv: NodeJS.ProcessEnv = {
    ...VALID_PROD_ENV,
    CHEFU_ACCOUNT_URL: '',
  };
  const result = validateBackendEnv(invalidEnv);
  assert.equal(result.isValid, false);
  assert.deepEqual(result.allMissing, ['CHEFU_ACCOUNT_URL']);
  assert.ok(result.error instanceof ConfigurationError);
  assert.match(
    result.error.message,
    /Configuration Error: CHEFU_ACCOUNT_URL/i,
  );
  assert.match(
    result.error.message,
    /Please add it to your environment variables and restart the application\./i,
  );
});

void test('validateBackendEnv fails and groups all missing variables when multiple are missing', () => {
  const invalidEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    // Missing all required production vars
  };
  const result = validateBackendEnv(invalidEnv);
  assert.equal(result.isValid, false);
  assert.ok(result.allMissing.length >= 5);
  assert.ok(result.error instanceof ConfigurationError);

  const msg = result.error.message;
  assert.match(msg, /Configuration Error: The following required environment variables are missing:/);
  assert.match(msg, /Core Server \/ CORS:/);
  assert.match(msg, /Authentication & Session:/);
  assert.match(msg, /OAuth2 \/ OIDC Server:/);
  assert.match(msg, /Firebase Admin:/);
  assert.match(msg, /FRONTEND_ORIGINS/);
  assert.match(msg, /AUTH_SESSION_SECRET/);
  assert.match(msg, /OAUTH_ISSUER/);
  assert.match(msg, /FIREBASE_PROJECT_ID/);
});

void test('validateBackendEnv rejects short AUTH_SESSION_SECRET in production', () => {
  const invalidEnv: NodeJS.ProcessEnv = {
    ...VALID_PROD_ENV,
    AUTH_SESSION_SECRET: 'short_secret',
  };
  const result = validateBackendEnv(invalidEnv);
  assert.equal(result.isValid, false);
  assert.ok(result.allMissing.includes('AUTH_SESSION_SECRET'));
  assert.match(result.error!.message, /at least 32 characters/);
});

void test('validateCloudinaryEnv and assertCloudinaryConfigured identify missing Cloudinary keys', () => {
  const emptyEnv: NodeJS.ProcessEnv = {};
  const group = validateCloudinaryEnv(emptyEnv);
  assert.equal(group.missing.length, 3);
  assert.deepEqual(
    group.missing.map(m => m.name),
    ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET'],
  );

  assert.throws(
    () => assertCloudinaryConfigured(emptyEnv),
    (err: unknown) => {
      assert.ok(err instanceof ConfigurationError);
      assert.match((err as Error).message, /CLOUDINARY_CLOUD_NAME/);
      assert.match((err as Error).message, /CLOUDINARY_API_KEY/);
      assert.match((err as Error).message, /CLOUDINARY_API_SECRET/);
      return true;
    },
  );

  const validCloudinaryEnv: NodeJS.ProcessEnv = {
    CLOUDINARY_CLOUD_NAME: 'test-cloud',
    CLOUDINARY_API_KEY: '1234567890',
    CLOUDINARY_API_SECRET: 'test_secret_key',
  };
  assert.doesNotThrow(() => assertCloudinaryConfigured(validCloudinaryEnv));
});

void test('production configuration requires all Cloudflare R2 fallback credentials', () => {
  const group = validateCloudflareR2Env({});
  assert.deepEqual(group.missing.map(({ name }) => name), [
    'CLOUDFLARE_R2_ACCOUNT_ID',
    'CLOUDFLARE_R2_BUCKET',
    'CLOUDFLARE_R2_ACCESS_KEY_ID',
    'CLOUDFLARE_R2_SECRET_ACCESS_KEY',
  ]);
  assert.equal(validateCloudflareR2Env(VALID_PROD_ENV).missing.length, 0);

  const missing = validateBackendEnv({
    ...VALID_PROD_ENV,
    CLOUDFLARE_R2_BUCKET: '',
  });
  assert.equal(missing.isValid, false);
  assert.ok(missing.allMissing.includes('CLOUDFLARE_R2_BUCKET'));
});

void test('Google Play billing configuration is optional until enabled and then validated', () => {
  assert.equal(validateGooglePlayBillingEnv({}).missing.length, 0);
  const valid = {
    GOOGLE_PLAY_BILLING_ENABLED: 'true',
    GOOGLE_PLAY_WIF_AUDIENCE: '//iam.googleapis.com/projects/123456789/locations/global/workloadIdentityPools/fly-billing/providers/fly',
    GOOGLE_PLAY_SERVICE_ACCOUNT_EMAIL: 'billing@chefu-technologies.iam.gserviceaccount.com',
    GOOGLE_PLAY_PACKAGE_NAME: 'za.co.chefu.cloudence',
    GOOGLE_PLAY_RTDN_AUDIENCE: 'https://api.example.com/cloudence/billing/google-play/notifications',
    GOOGLE_PLAY_RTDN_SERVICE_ACCOUNT_EMAIL: 'pubsub@example.com',
  };
  assert.equal(validateGooglePlayBillingEnv(valid).missing.length, 0);
  assert.deepEqual(
    validateGooglePlayBillingEnv({ GOOGLE_PLAY_BILLING_ENABLED: 'true' })
      .missing.map(({ name }) => name),
    [
      'GOOGLE_PLAY_PACKAGE_NAME',
      'GOOGLE_PLAY_RTDN_AUDIENCE',
      'GOOGLE_PLAY_RTDN_SERVICE_ACCOUNT_EMAIL',
      'GOOGLE_PLAY_WIF_AUDIENCE',
      'GOOGLE_PLAY_SERVICE_ACCOUNT_EMAIL',
    ],
  );
  assert.ok(
    validateGooglePlayBillingEnv({
      ...valid,
      GOOGLE_PLAY_PACKAGE_NAME: 'another.package',
    }).missing.some(({ name }) => name === 'GOOGLE_PLAY_PACKAGE_NAME'),
  );
  for (const audience of ['https://evil.example/token', '//iam.googleapis.com/projects/chefu-technologies/locations/global/workloadIdentityPools/pool/providers/fly']) {
    assert.ok(validateGooglePlayBillingEnv({ ...valid, GOOGLE_PLAY_WIF_AUDIENCE: audience })
      .missing.some(({ name }) => name === 'GOOGLE_PLAY_WIF_AUDIENCE'));
  }
  assert.ok(validateGooglePlayBillingEnv({ ...valid, GOOGLE_PLAY_SERVICE_ACCOUNT_EMAIL: 'someone@example.com' })
    .missing.some(({ name }) => name === 'GOOGLE_PLAY_SERVICE_ACCOUNT_EMAIL'));
  const legacyOnly = { ...valid, GOOGLE_PLAY_WIF_AUDIENCE: '', GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: '{"private_key":"old-key"}' };
  assert.ok(validateGooglePlayBillingEnv(legacyOnly).missing.some(({ name }) => name === 'GOOGLE_PLAY_WIF_AUDIENCE'));
  assert.ok(
    validateGooglePlayBillingEnv({
      GOOGLE_PLAY_BILLING_ENABLED: 'yes',
    }).missing.some(({ name }) => name === 'GOOGLE_PLAY_BILLING_ENABLED'),
  );
});

void test('validatePayFastEnv identifies missing keys including mandatory passphrase', () => {
  const partialEnv: NodeJS.ProcessEnv = {
    PAYFAST_MERCHANT_ID: '12345678',
    PAYFAST_MERCHANT_KEY: 'abc123def456',
  };
  const groupWithMissingPassphrase = validatePayFastEnv(partialEnv);
  assert.equal(groupWithMissingPassphrase.missing.length, 1);
  assert.equal(groupWithMissingPassphrase.missing[0].name, 'PAYFAST_PASSPHRASE');

  const fullEnv: NodeJS.ProcessEnv = {
    ...partialEnv,
    PAYFAST_PASSPHRASE: 'secure_salt_passphrase',
  };
  assert.doesNotThrow(() => assertPayFastConfigured(fullEnv));
});

void test('validateResendEnv and assertResendConfigured identify missing RESEND_API_KEY', () => {
  assert.throws(
    () => assertResendConfigured({}),
    (err: unknown) => {
      assert.ok(err instanceof ConfigurationError);
      assert.match((err as Error).message, /RESEND_API_KEY/);
      return true;
    },
  );

  assert.doesNotThrow(() =>
    assertResendConfigured({ RESEND_API_KEY: 're_test_123456789' }),
  );
});

void test('validateGeminiEnv and assertGeminiConfigured identify missing GEMINI_API_KEY', () => {
  assert.throws(
    () => assertGeminiConfigured({}),
    (err: unknown) => {
      assert.ok(err instanceof ConfigurationError);
      assert.match((err as Error).message, /GEMINI_API_KEY/);
      return true;
    },
  );

  assert.doesNotThrow(() =>
    assertGeminiConfigured({ GEMINI_API_KEY: 'AIzaSy_fake_test_key_123' }),
  );
});

void test('Error messages never leak secret token contents', () => {
  const secretValue = 'super_secret_raw_token_xyz_never_leak';
  const customEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    AUTH_SESSION_SECRET: secretValue.slice(0, 10), // too short
  };
  const result = validateBackendEnv(customEnv);
  assert.equal(result.isValid, false);
  const msg = result.error!.message;
  assert.equal(msg.includes(secretValue), false);
  assert.equal(msg.includes(secretValue.slice(0, 10)), false);
});
