// Authorized aggregate data only. Never use this for identities or permission checks.
import { managementCount } from "./management-performance";

export class ManagementReadCache {
  private readonly entries = new Map<string, { value: Promise<unknown>; until: number }>();
  private readonly stats = { hits: 0, misses: 0, coalesced: 0, failures: 0 };
  constructor(private readonly now = Date.now, private readonly maxEntries = 64) {}
  async read<T>(key: string, load: () => Promise<T>, ttlMs = 30_000): Promise<T> {
    const existing = this.entries.get(key);
    if (existing && existing.until > this.now()) {
      managementCount(existing.until === Infinity ? "aggregateCacheCoalesced" : "aggregateCacheHits");
      if (existing.until === Infinity) this.stats.coalesced++;
      else this.stats.hits++;
      return existing.value as Promise<T>;
    }
    this.stats.misses++;
    managementCount("aggregateCacheMisses");
    const entry = { value: Promise.resolve().then(load) as Promise<unknown>, until: Infinity };
    this.entries.set(key, entry);
    while (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value!);
    try {
      const value = await entry.value as T;
      entry.until = this.now() + ttlMs;
      return value;
    } catch (error) {
      this.stats.failures++;
      managementCount("aggregateCacheFailures");
      if (this.entries.get(key) === entry) this.entries.delete(key);
      throw error;
    }
  }
  clear() { this.entries.clear(); }
  diagnostics() { return { ...this.stats, entries: this.entries.size }; }
}
