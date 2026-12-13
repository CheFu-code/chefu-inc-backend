import assert from 'node:assert/strict';
import { FieldValue } from 'firebase-admin/firestore';
import type { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';

function merge(target: Record<string, any>, source: Record<string, any>) {
  const result = { ...target };
  for (const [key, value] of Object.entries(source)) {
    if (value instanceof FieldValue) {
      if (value.isEqual(FieldValue.delete())) delete result[key];
      else result[key] = 'server-time';
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      result[key] = merge(result[key] || {}, value);
    } else result[key] = value;
  }
  return result;
}

export function topicFixture() {
  const rows = new Map<string, any>();
  let writes = 0;
  let barrier = Promise.resolve();
  const ref = (path: string): any => ({ path, id: path.split('/').at(-1),
    get: async () => ({ exists: rows.has(path), data: () => structuredClone(rows.get(path)) }),
  });
  const db: any = {
    collection: (collection: string) => ({ doc: (id: string) => ref(`${collection}/${id}`) }),
    runTransaction(task: (transaction: any) => Promise<any>) {
      const result = barrier.then(async () => {
        const pending: Array<() => void> = [];
        const transaction = {
          get(reference: any) { assert.equal(pending.length, 0, 'Firestore reads must precede writes'); return reference.get(); },
          set(reference: any, value: any, options?: { merge?: boolean; mergeFields?: string[] }) {
            pending.push(() => {
              writes++;
              const current = rows.get(reference.path) || {};
              rows.set(reference.path, options?.mergeFields
                ? { ...current, ...value } : merge(options?.merge ? current : {}, value));
            });
          },
        };
        const value = await task(transaction);
        pending.forEach(write => write());
        return value;
      });
      barrier = result.then(() => undefined, () => undefined);
      return result;
    },
  };
  const email = 'alice@example.test';
  rows.set(`users/${email}`, { emailPreferences: { security: true, newsletters: false, promotions: false } });
  return { rows, email, db, writes: () => writes, firebase: { db: () => db } as FirebaseAdminService };
}
