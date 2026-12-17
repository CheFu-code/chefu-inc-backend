// An atomic, serial transaction fixture: failed callbacks discard all writes.
// This intentionally catches throwing after queued revocation updates.
export function oauthMemory(initial: Record<string, Record<string, unknown>>) {
  const rows = new Map(Object.entries(initial));
  const stats = { reads: 0, writes: 0 };
  let tail = Promise.resolve();
  const collection = (name: string) => {
    const query = (filters: Array<[string, unknown]>, cap = Infinity): any => ({
      filters, name, cap,
      where: (field: string, _op: string, value: unknown) => query([...filters, [field, value]], cap),
      limit: (count: number) => query(filters, count),
    });
    return { ...query([]), doc: (id: string) => ({
      id: `${name}/${id}`,
      get: async () => { stats.reads++; return snapshot(`${name}/${id}`); },
      set: async (data: Record<string, unknown>, options?: { merge?: boolean }) => { stats.writes++; rows.set(`${name}/${id}`, options?.merge ? { ...rows.get(`${name}/${id}`), ...data } : data); },
    }) };
  };
  const snapshot = (id: string) => ({ exists: rows.has(id), ref: { id }, data: () => rows.get(id) && { ...rows.get(id) } });
  const db = {
    collection,
    batch: () => {
      const writes: Array<[string, Record<string, unknown>, boolean]> = [];
      return {
        set: (ref: any, data: Record<string, unknown>, options?: { merge?: boolean }) => { writes.push([ref.id, data, Boolean(options?.merge)]); },
        commit: async () => { for (const [id, data, merge] of writes) { rows.set(id, merge ? { ...rows.get(id), ...data } : data); stats.writes++; } },
      };
    },
    runTransaction: (callback: (transaction: any) => Promise<unknown>) => {
      const run = tail.then(async () => {
        const writes: Array<[string, Record<string, unknown>, boolean]> = [];
        const result = await callback({
          get: async (ref: any) => {
            if (ref.id) { stats.reads++; return snapshot(ref.id); }
            const docs = [...rows.keys()].filter(id => id.startsWith(`${ref.name}/`) &&
              ref.filters.every(([field, value]: [string, unknown]) => rows.get(id)?.[field] === value))
              .slice(0, ref.cap).map(snapshot);
            stats.reads += Math.max(1, docs.length);
            return { docs, size: docs.length };
          },
          update: (ref: any, data: Record<string, unknown>) => writes.push([ref.id, data, true]),
          set: (ref: any, data: Record<string, unknown>) => writes.push([ref.id, data, false]),
        });
        for (const [id, data, merge] of writes) {
          rows.set(id, merge ? { ...rows.get(id), ...data } : data);
          stats.writes++;
        }
        return result;
      });
      tail = run.then(() => undefined, () => undefined);
      return run;
    },
  };
  return { rows, stats, db };
}
