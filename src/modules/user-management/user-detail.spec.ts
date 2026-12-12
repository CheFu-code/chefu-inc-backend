import "reflect-metadata";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FirebaseAdminService } from "../firebase-admin/firebase-admin.service";
import type { SecurityEventsService } from "../auth/security-events.service";
import type { ResendService } from "../email/resend.service";
import { UserManagementService } from "./user-management.service";

function fixture() {
  const calls: string[] = [];
  let authError: unknown;
  let exists = true;
  const profile = { fullname: "A User", roles: ["user"], gender: "female", password: "private", recentSecurityActivity: ["private"], updatedAt: "2026-12-01T12:00:00Z" };
  const firebase = {
    db: () => ({ collection: (name: string) => ({
      doc: (email: string) => ({ get: async () => {
        calls.push(`${name}/${email}`);
        return { exists, data: () => profile };
      } }),
    }) }),
    auth: () => ({ getUserByEmail: async (email: string) => {
      calls.push(`auth/${email}`);
      if (authError) throw authError;
      return {
        uid: "target", email, emailVerified: true, disabled: false,
        phoneNumber: "+27000000000", providerData: [{ providerId: "password", accessToken: "private" }],
        metadata: { creationTime: "2026-01-01T12:00:00Z", lastSignInTime: "2026-12-01T12:00:00Z" },
        multiFactor: { enrolledFactors: [{ uid: "private" }] },
      };
    } }),
  } as unknown as FirebaseAdminService;
  return {
    service: new UserManagementService(firebase, {} as SecurityEventsService, {} as ResendService), calls,
    failAuth: (error: unknown) => { authError = error; },
    missing: () => { exists = false; },
  };
}

test("details use an exact profile/auth lookup and expose only allowlisted fields", async () => {
  const { service, calls } = fixture();
  const detail = await service.detail(" USER@example.test ");
  assert.deepEqual(calls, ["users/user@example.test", "auth/user@example.test"]);
  assert.equal(detail.name, "A User");
  assert.equal(detail.mfaEnrolled, true);
  assert.deepEqual(detail.providers, ["password"]);
  assert.equal(detail.authLastSignInAt, "2026-12-01T12:00:00.000Z");
  for (const key of ["gender", "password", "recentSecurityActivity", "providerData", "multiFactor"])
    assert.equal(key in detail, false);
  assert.equal(JSON.stringify(detail).includes("private"), false);
});

test("missing authentication remains inspectable while infrastructure failures surface", async () => {
  const f = fixture();
  f.failAuth({ code: "auth/user-not-found" });
  const detail = await f.service.detail("user@example.test");
  assert.equal(detail.uid, null);
  assert.equal(detail.status, "Unavailable");
  assert.equal(detail.mfaEnrolled, null);
  f.failAuth(new Error("Auth unavailable"));
  await assert.rejects(f.service.detail("user@example.test"), /Auth unavailable/);
  f.missing();
  await assert.rejects(f.service.detail("user@example.test"), /profile not found/);
});

test("invalid detail targets are rejected before reading any records", async () => {
  const f = fixture();
  for (const email of [undefined, "../users", "", "a/b@example.test", "x".repeat(255), ["user@example.test"]]) {
    await assert.rejects(f.service.detail(email as string), /Invalid account email/);
  }
  assert.deepEqual(f.calls, []);
});

test("targeted audit uses an equality index, bounds reads, and rejects another account's cursor", async () => {
  const calls: unknown[] = [];
  const query = {
    where: (...args: unknown[]) => { calls.push(args); return query; },
    orderBy: () => query,
    limit: (size: number) => { calls.push(size); return query; },
    get: async () => ({ docs: [] }),
    doc: () => ({ get: async () => ({ exists: true, data: () => ({ target: "other@example.test" }) }) }),
  };
  const service = new UserManagementService({ db: () => ({ collection: () => query }) } as unknown as FirebaseAdminService, {} as SecurityEventsService, {} as ResendService);
  assert.deepEqual(await service.audit(undefined, "User@example.test"), { events: [], nextCursor: null });
  assert.deepEqual(calls, [["target", "==", "user@example.test"], 26]);
  await assert.rejects(service.audit("otherCursor", "user@example.test"), /no longer exists in this view/);
});


test("profile and authentication lookups start concurrently with no duplicate reads", async () => {
  const calls: string[] = [];
  let releaseProfile!: (value: unknown) => void;
  let releaseAuth!: (value: unknown) => void;
  const profileRead = new Promise((resolve) => { releaseProfile = resolve; });
  const authRead = new Promise((resolve) => { releaseAuth = resolve; });
  const firebase = {
    db: () => ({ collection: () => ({ doc: () => ({ get: () => {
      calls.push("profile"); return profileRead;
    } }) }) }),
    auth: () => ({ getUserByEmail: () => { calls.push("auth"); return authRead; } }),
  } as unknown as FirebaseAdminService;
  const service = new UserManagementService(firebase, {} as SecurityEventsService, {} as ResendService);
  const result = service.detail("user@example.test");
  assert.deepEqual(calls, ["profile", "auth"]);
  releaseProfile({ exists: true, data: () => ({ fullname: "A User" }) });
  releaseAuth({ uid: "target", metadata: {}, providerData: [] });
  assert.equal((await result).name, "A User");
  assert.equal(calls.length, 2);
});

test("session reuses only the matching identity verified by this request's guard", async () => {
  let reads = 0;
  const service = new UserManagementService({ auth: () => ({ getUser: async () => {
    reads++; return { displayName: "Fresh", photoURL: null };
  } }) } as unknown as FirebaseAdminService, {} as SecurityEventsService, {} as ResendService);
  const actor = { uid: "admin", email: "admin@example.test", roles: ["admin"] };
  const reused = await service.session(actor, { uid: "admin", displayName: "Verified" });
  assert.equal(reused.name, "Verified");
  assert.equal(reads, 0);
  const fresh = await service.session(actor, { uid: "other", displayName: "Wrong account" });
  assert.equal(fresh.name, "Fresh");
  assert.equal(reads, 1);
});
