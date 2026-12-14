import assert from 'node:assert/strict';
import { FieldPath, FieldValue } from 'firebase-admin/firestore';
import type { FirebaseAdminService } from '../../firebase-admin/firebase-admin.service';
import type { CloudenceBillingService } from '../cloudence-billing.service';
import type { CloudflareR2StorageService } from '../../../common/cloudflare-r2-storage.service';
import type { CloudinaryStorageService } from '../../../common/cloudinary-storage.service';
import type { RuntimeLimitService } from '../../../common/runtime-limit.service';
import type { CloudenceFileDocument } from '../cloudence.types';

export const owner = { uid: 'owner', email: 'owner@example.test', roles: [] };
export const stranger = { uid: 'stranger', email: 'stranger@example.test', roles: [] };
export function file(id = 'file', size = 10): CloudenceFileDocument {
  return { id, ownerId: owner.uid, owner: { id: owner.uid, fullName: 'Owner', email: owner.email }, name: 'report.txt',
    type: 'document', extension: 'txt', size, url: '', publicId: '', resourceType: 'raw', storageProvider: 'r2',
    storageKey: `cloudence/owner/${id}`, deliveryType: 'authenticated', users: ['friend@example.test'], isDeleted: false,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
}
export function libraryFixture() {
  const records = new Map<string, any>(), deleted: string[] = [];
  const operations = {
    queries: [] as { path: string; limit: number; selected?: string[]; returned: number; orders: string[]; filters: any[] }[],
    readOnlyTransactions: 0, batchReads: 0, documentReads: 0, emptyQueryReads: 0, writes: 0,
    readsByPath: {} as Record<string, number>, writesByPath: {} as Record<string, number>,
    // Billing model only: assume one examined index entry per returned row.
    // Real scanned entries require Firestore Query Explain; these are not measured.
    estimatedIndexReads: 0,
  };
  let plan: 'free' | '50gb' | '100gb' = '100gb', failDelete = false, tail = Promise.resolve();
  const clone = (value: any): any => Array.isArray(value) ? value.map(clone) : value && Object.getPrototypeOf(value) === Object.prototype
    ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clone(item)])) : value;
  const compare = (value: any) => value?.toMillis ? value.toMillis() : value;
  const snapshot = (path: string, selected?: string[]) => {
    const value = records.get(path), data = !value ? undefined : selected
      ? Object.fromEntries(selected.filter(key => value[key] !== undefined).map(key => [key, clone(value[key])])) : clone(value);
    return { id: path.split('/').at(-1), ref: reference(path), exists: !!value, data: () => data };
  };
  function write(path: string, data: any, merge: boolean) {
    operations.writes++;
    operations.writesByPath[path] = (operations.writesByPath[path] || 0) + 1;
    const result = merge ? { ...records.get(path) } : {};
    for (const [key, value] of Object.entries(data)) {
      if (value instanceof FieldValue && value.isEqual(FieldValue.delete())) delete result[key];
      else result[key] = value;
    }
    records.set(path, result);
  }
  function reference(path: string): any {
    return { path, id: path.split('/').at(-1), get: async () => {
      operations.documentReads++;
      operations.readsByPath[path] = (operations.readsByPath[path] || 0) + 1;
      return snapshot(path);
    }, collection: (name: string) => query(`${path}/${name}`) };
  }
  function query(path: string, filters: any[] = [], maximum = Infinity, orders: string[] = [], selected?: string[], after?: any[]): any {
    const valueOf = (entry: [string, any], field: string) => field === '__name__' ? entry[0].split('/').at(-1) : compare(entry[1][field]);
    const compareTo = (a: any[], b: any[]) => {
      for (let index = 0; index < a.length; index++) { if (a[index] < b[index]) return -1; if (a[index] > b[index]) return 1; } return 0;
    };
    return { path, doc: (id: string) => reference(`${path}/${id}`),
      where: (...filter: any[]) => query(path, [...filters, filter], maximum, orders, selected, after),
      limit: (limit: number) => query(path, filters, limit, orders, selected, after),
      orderBy: (field: any) => query(path, filters, maximum, [...orders, field instanceof FieldPath ? '__name__' : field], selected, after),
      select: (...fields: string[]) => query(path, filters, maximum, orders, fields, after),
      startAfter: (...values: any[]) => query(path, filters, maximum, orders, selected, values),
      get: async () => {
        let matches = [...records.entries()].filter(([key, data]) => key.startsWith(`${path}/`) && key.split('/').length === path.split('/').length + 1 &&
          filters.every(([field, op, value]) => op === '==' ? compare(data[field]) === compare(value) : op === 'array-contains' ? Array.isArray(data[field]) && data[field].includes(value) : op === '<=' ? compare(data[field]) <= compare(value) : compare(data[field]) > compare(value)));
        if (orders.length) matches = matches.filter(entry => orders.every(field => valueOf(entry, field) !== undefined))
          .sort((a, b) => compareTo(orders.map(field => valueOf(a, field)), orders.map(field => valueOf(b, field))));
        if (after) matches = matches.filter(entry => compareTo(orders.map(field => valueOf(entry, field)), after) > 0);
        const docs = matches.slice(0, maximum).map(([key]) => snapshot(key, selected));
        operations.documentReads += docs.length;
        if (!docs.length) operations.emptyQueryReads++;
        const rangeFields = new Set(filters.filter(([, op]) => op !== '==').map(([field]) => field));
        if (orders.includes('__name__')) rangeFields.add('__name__');
        if (rangeFields.size) orders.forEach(field => rangeFields.add(field));
        if (rangeFields.size > 1) operations.estimatedIndexReads += Math.ceil(docs.length / 1000);
        operations.queries.push({ path, limit: maximum, selected, returned: docs.length, orders, filters });
        return { docs, size: docs.length };
      } };
  }
  const db: any = { collection: query,
    getAll: async (...refs: any[]) => {
      operations.batchReads++;
      const options = refs.at(-1)?.fieldMask ? refs.pop() : undefined;
      return refs.map(ref => snapshot(ref.path, options?.fieldMask));
    },
    runTransaction: async (operation: any, options?: { readOnly?: boolean }) => {
    if (options?.readOnly) { operations.readOnlyTransactions++; return operation({ get: (ref: any) => ref.get() }); }
    const previous = tail; let unlock!: () => void;
    tail = new Promise(resolve => { unlock = resolve; }); await previous;
    const writes: (() => void)[] = [];
    try {
      const tx = { get: async (ref: any) => { assert.equal(writes.length, 0, 'Firestore transactions must read before writing'); return ref.get(); },
        getAll: async (...refs: any[]) => { assert.equal(writes.length, 0); return Promise.all(refs.map(ref => ref.get())); },
        delete: (ref: any) => writes.push(() => { records.delete(ref.path); operations.writes++; }),
        update: (ref: any, data: any) => writes.push(() => write(ref.path, data, true)),
        set: (ref: any, data: any) => writes.push(() => write(ref.path, data, false)) };
      const result = await operation(tx); writes.forEach(apply => apply()); return result;
    } finally { unlock(); }
  } };
  return { db, records, deleted, operations, firebase: { db: () => db } as FirebaseAdminService,
    billing: { getEntitlement: async () => ({ plan }) } as unknown as CloudenceBillingService,
    r2: { delete: async (key: string) => { if (failDelete) throw Error('Storage unavailable'); deleted.push(key); } } as unknown as CloudflareR2StorageService,
    cloudinary: {} as CloudinaryStorageService,
    limits: { reserve: async () => ({ limited: false }) } as unknown as RuntimeLimitService,
    set plan(value: typeof plan) { plan = value; }, set failDelete(value: boolean) { failDelete = value; } };
}
