export type RuntimeLimitStore = 'memory' | 'redis' | 'firestore';

export function resolveRuntimeLimitStore(
  env: NodeJS.ProcessEnv = process.env,
): RuntimeLimitStore {
  if (env.NODE_ENV === 'test') return 'memory';

  const configuredStore = env.RUNTIME_LIMIT_STORE?.trim().toLowerCase();
  if (configuredStore) {
    if (
      configuredStore !== 'memory' &&
      configuredStore !== 'redis' &&
      configuredStore !== 'firestore'
    ) {
      throw new Error(
        'RUNTIME_LIMIT_STORE must be memory, redis, or firestore.',
      );
    }
    return configuredStore;
  }

  const hasRedisConnection = [
    env.RUNTIME_LIMIT_REDIS_URL,
    env.REDIS_URL,
    env.REDIS_HOST,
  ].some((value) => Boolean(value?.trim()));
  return env.NODE_ENV === 'production' && hasRedisConnection
    ? 'redis'
    : 'memory';
}

export function hasDistributedRuntimeLimitStore(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  try {
    return resolveRuntimeLimitStore(env) !== 'memory';
  } catch {
    return false;
  }
}
