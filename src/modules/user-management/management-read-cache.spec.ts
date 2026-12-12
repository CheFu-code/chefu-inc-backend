import assert from "node:assert/strict";
import { test } from "node:test";
import { ManagementReadCache } from "./management-read-cache";

test("aggregate requests coalesce and expire without polling or cache writes", async () => {
  let now = 0, calls = 0;
  const cache = new ManagementReadCache(() => now);
  const load = async () => ++calls;
  const first = await Promise.all(Array.from({ length: 20 }, () => cache.read("admin-a:summary", load)));
  assert.ok(first.every((value) => value === 1));
  assert.equal(calls, 1);
  now = 29_999;
  assert.equal(await cache.read("admin-a:summary", load), 1);
  assert.equal(await cache.read("admin-b:summary", load), 2, "administrators have separate keys");
  now = 30_001;
  assert.equal(await cache.read("admin-a:summary", load), 3);
  cache.clear();
  assert.equal(await cache.read("admin-a:summary", load), 4);
});

test("a failure is not cached and an invalidated in-flight aggregate cannot replace new data", async () => {
  const cache = new ManagementReadCache();
  await assert.rejects(cache.read("a", async () => { throw new Error("offline"); }), /offline/);
  assert.equal(await cache.read("a", async () => "recovered"), "recovered");
  let release!: (value: string) => void;
  const old = cache.read("b", () => new Promise<string>((resolve) => { release = resolve; }));
  await Promise.resolve();
  cache.clear();
  assert.equal(await cache.read("b", async () => "new"), "new");
  release("old"); await old;
  assert.equal(await cache.read("b", async () => "unexpected"), "new");
});

test("large key sets stay bounded", async () => {
  const cache = new ManagementReadCache(Date.now, 8);
  for (let index = 0; index < 1000; index++) await cache.read(String(index), async () => index);
  assert.equal(cache.diagnostics().entries, 8);
});
