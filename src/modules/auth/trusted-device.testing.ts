import { Timestamp } from 'firebase-admin/firestore';
import type { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';
import type { Request, Response } from 'express';
import { TrustedDeviceService } from './trusted-device.service';
import { parseDeviceToken, trustedDeviceCookieName } from './trusted-device-token';

type Data = Record<string, any>;
export function trustedDeviceFixture() {
  process.env.AUTH_TRUSTED_DEVICE_SECRET = 'test-only-trusted-browser-signing-key-32-characters';
  const records = new Map<string, Data>();
  const user = { uid: 'alice', email: 'alice@example.test', emailVerified: true, disabled: false,
    tokensValidAfterTime: new Date(Date.now() - 60_000).toISOString(), multiFactor: { enrolledFactors: [] as unknown[] } };
  const ref = (key: string) => ({ key, id: key.split('/').at(-1), get: async () => snapshot(key),
    set: async (data: Data) => records.set(key, { ...records.get(key), ...data }),
    create: async (data: Data) => records.set(key, data) });
  const snapshot = (key: string) => ({ ref: ref(key), id: key.split('/').at(-1), exists: records.has(key), data: () => records.get(key) });
  const query = (collection: string, field?: string, op?: string, value?: unknown, max = Infinity): any => ({
    collection, field, op, value, max,
    where: (nextField: string, nextOp: string, nextValue: unknown) => query(collection, nextField, nextOp, nextValue, max),
    limit: (count: number) => query(collection, field, op, value, count),
    get: async () => {
      const docs = [...records].filter(([key, data]) => key.startsWith(collection + '/') && (!field ||
        (op === '==' ? data[field] === value : data[field]?.toMillis() <= (value as Timestamp).toMillis())))
        .slice(0, max).map(([key]) => snapshot(key));
      return { docs, empty: !docs.length, size: docs.length };
    },
    doc: (id: string) => ref(`${collection}/${id}`),
  });
  let queue = Promise.resolve();
  let writes = 0;
  const db = {
    collection: (name: string) => query(name),
    runTransaction: (fn: (transaction: any) => Promise<unknown>) => {
      const run = queue.then(async () => {
        const pending: Array<() => void> = [];
        const result = await fn({
          get: (target: any) => target.get(),
          create: (target: any, data: Data) => pending.push(() => { if (records.has(target.key)) throw new Error('exists'); records.set(target.key, data); }),
          set: (target: any, data: Data) => pending.push(() => { records.set(target.key, { ...records.get(target.key), ...data }); }),
          update: (target: any, data: Data) => pending.push(() => { records.set(target.key, { ...records.get(target.key), ...data }); }),
          delete: (target: any) => pending.push(() => { records.delete(target.key); }),
        });
        for (const write of pending) { write(); writes++; }
        return result;
      });
      queue = run.then(() => {}, () => {});
      return run;
    },
    batch: () => {
      const pending: Array<() => void> = [];
      return { delete: (target: any) => pending.push(() => { records.delete(target.key); }),
        commit: async () => { pending.forEach(write => write()); } };
    },
  };
  const auth = { getUser: async () => user, getUserByEmail: async () => user,
    verifySessionCookie: async () => ({ uid: user.uid, email: user.email, auth_time: Math.floor(Date.now() / 1000) }),
    verifyIdToken: async () => ({ uid: user.uid, email: user.email, email_verified: true, auth_time: Math.floor(Date.now() / 1000) }),
    revokeRefreshTokens: async () => { user.tokensValidAfterTime = new Date(Date.parse(user.tokensValidAfterTime) + 10_000).toISOString(); },
    createCustomToken: async () => 'custom-token', createSessionCookie: async () => 'session-cookie' };
  const firebase = { db: () => db, auth: () => auth, projectId: () => 'test' } as unknown as FirebaseAdminService;
  const service = new TrustedDeviceService(firebase);
  const cookies: Array<{ name: string; value: string; options: any }> = [];
  const request = { cookies: {}, headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0) Chrome/130.0' }, socket: {} } as Request;
  const response = { cookie: (name: string, value: string, options: unknown) => { cookies.push({ name, value, options }); },
    clearCookie: (name: string) => { cookies.push({ name, value: '', options: {} }); } } as unknown as Response;
  const register = async () => {
    await service.register(user.uid, { uid: user.uid, factor: 'email_otp', verifiedAt: Date.now() }, request, response);
    request.cookies[trustedDeviceCookieName()] = cookies.at(-1)!.value;
    return parseDeviceToken(request.cookies[trustedDeviceCookieName()])!.id;
  };
  return { records, user, auth, db, firebase, service, cookies, request, response, register, writes: () => writes };
}
