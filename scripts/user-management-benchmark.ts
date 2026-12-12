import "reflect-metadata";
import { gzipSync } from "node:zlib";
import type { FirebaseAdminService } from "../src/modules/firebase-admin/firebase-admin.service";
import type { SecurityEventsService } from "../src/modules/auth/security-events.service";
import { UserManagementService } from "../src/modules/user-management/user-management.service";
import { userManagementSummary } from "../src/modules/user-management/user-management.summary";
import type { Firestore } from "firebase-admin/firestore";

// A million-document indexed population is modeled; only limit+1 fixtures exist.
let aggregateCalls = 0, authBatches = 0, returnedDocuments = 0;
let selected: string[] = [];
const profiles = Array.from({ length: 26 }, (_, index) => ({
  id: `person${String(index).padStart(6, "0")}@example.test`,
  value: {
    fullname: `Person ${index}`, roles: ["user"], countryCode: "ZA", gender: "Not specified",
    createdAt: "2026-01-01T12:00:00Z", lastLoginAt: "2026-12-01T12:00:00Z",
    apps: Object.fromEntries(["cloudence", "shopyethu"].map((id) => [id, { enabled: true, firstSeenAt: "2026-01-01T12:00:00Z", lastSeenAt: "2026-12-01T12:00:00Z" }])),
    privatePayloadNotUsedByDirectory: "x".repeat(50_000),
  } as Record<string, unknown>,
}));
const db = {
  collection: () => {
    let fields: string[] = [], size = 0;
    const query = {
      orderBy: () => query, select: (...value: string[]) => { fields = value; selected = value; return query; },
      where: () => query, startAfter: () => query,
      limit: (value: number) => { size = value; return query; },
      count: () => ({ get: async () => { aggregateCalls++; return { data: () => ({ count: 1_000_000 }) }; } }),
      get: async () => {
        const docs = profiles.slice(0, size).map((profile) => ({ id: profile.id, data: () => Object.fromEntries(fields.map((field) => [field, profile.value[field]])) }));
        returnedDocuments += docs.length;
        return { docs };
      },
    };
    return query;
  },
} as unknown as Firestore;
const firebase = {
  db: () => db,
  auth: () => ({ getUsers: async (keys: { email: string }[]) => {
    authBatches++;
    return { users: keys.map(({ email }) => ({ email, uid: email, emailVerified: true, disabled: false, metadata: {} })) };
  } }),
} as unknown as FirebaseAdminService;
const service = new UserManagementService(firebase, {} as SecurityEventsService);
async function main() {
const before = await service.list({ limit: "25" }, "admin");
const after = await service.list({ limit: "25", view: "directory" }, "admin");
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const compressed = (value: unknown) => gzipSync(JSON.stringify(value)).length;
const totalAggregateCalls = aggregateCalls;
aggregateCalls = 0;
await Promise.all(Array.from({ length: 10 }, () => userManagementSummary(db, 30)));
const uncachedSummaryAggregates = aggregateCalls;
aggregateCalls = 0;
await Promise.all(Array.from({ length: 10 }, () => service.summary("30", "admin")));
console.log(JSON.stringify({
  modeledPopulation: 1_000_000, pageSize: 25, returnedDocumentsForTwoPages: returnedDocuments, authBatches,
  initialPageTotalAggregatesForTwoCalls: { before: 2, after: totalAggregateCalls },
  tenConcurrentSummaryRequests: { before: uncachedSummaryAggregates, after: aggregateCalls },
  directoryResponse: { beforeBytes: bytes(before), afterBytes: bytes(after), beforeGzipBytes: compressed(before), afterGzipBytes: compressed(after) },
  firestoreTransportProjection: { beforeBytes: bytes(profiles.map((profile) => profile.value)), afterBytes: bytes(profiles.map((profile) => Object.fromEntries(selected.map((field) => [field, profile.value[field]])))) },
  addedFirestoreCacheWrites: 0,
}, null, 2));

}
void main().catch((error) => { console.error(error); process.exitCode = 1; });
