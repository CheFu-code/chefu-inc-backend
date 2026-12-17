import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import type { UserRecord } from "firebase-admin/auth";
import { FieldPath, FieldValue } from "firebase-admin/firestore";
import { FirebaseAdminService } from "../firebase-admin/firebase-admin.service";
import { SecurityEventsService } from "../auth/security-events.service";
import type { AuthenticatedUser } from "../auth/authenticated-user";
import type { UpdateManagedUserDto } from "./user-management.dto";
import { userManagementSummary } from "./user-management.summary";
import { managedApps } from './managed-apps';
import { managedCountry } from './managed-country';
import { sharedGender } from '../auth/shared-profile';
import { ManagementReadCache } from './management-read-cache';
import { managementCount, managementStage } from './management-performance';
import type { VerifiedAdminProfile } from './user-management.guard';
import { ResendService } from '../email/resend.service';
import { Country } from 'country-state-city';

export function pageSize(value?: string) {
  if (value !== undefined && typeof value !== "string")
    throw new BadRequestException("Invalid limit.");
  const size = value === undefined ? 25 : Number(value);
  if (!Number.isInteger(size) || size < 1 || size > 100)
    throw new BadRequestException("limit must be between 1 and 100.");
  return size;
}

export function managedRoles(existing: unknown, role: string) {
  const managed = new Set(["user", "admin", "moderator", "support"]);
  const other = Array.isArray(existing)
    ? existing.filter(
        (value): value is string =>
          typeof value === "string" && !managed.has(value.trim().toLowerCase()),
      )
    : [];
  return [...other, role];
}

@Injectable()
export class UserManagementService {
  private readonly aggregateCache = new ManagementReadCache();
  constructor(
    @Inject(FirebaseAdminService)
    private readonly firebase: FirebaseAdminService,
    @Inject(SecurityEventsService)
    private readonly security: SecurityEventsService,
    @Inject(ResendService)
    private readonly resend: ResendService,
  ) {}

  async session(actor: AuthenticatedUser, verified?: VerifiedAdminProfile) {
    const record = verified?.uid === actor.uid ? verified : await this.firebase.auth().getUser(actor.uid);
    return {
      uid: actor.uid,
      email: actor.email,
      name: record.displayName || actor.email,
      photoURL: record.photoURL || null,
      roles: actor.roles,
    };
  }

  async list(input: { limit?: string; cursor?: string; search?: string; view?: string }, actorUid = "internal") {
    const limit = pageSize(input.limit);
    if (input.search !== undefined && typeof input.search !== "string")
      throw new BadRequestException("Invalid email search.");
    if (input.cursor !== undefined && typeof input.cursor !== "string")
      throw new BadRequestException("Invalid cursor.");
    const search = (input.search || "").trim().toLowerCase();
    if (input.view !== undefined && input.view !== "directory") throw new BadRequestException("Invalid users view.");
    if (search.length > 254 || search.includes("/"))
      throw new BadRequestException("Invalid email search.");
    if (
      input.cursor &&
      (input.cursor.length > 254 || input.cursor.includes("/"))
    )
      throw new BadRequestException("Invalid cursor.");
    let base = this.firebase
      .db()
      .collection("users")
      .orderBy(FieldPath.documentId())
      .select("fullname", "roles", "apps", "country", "countryCode", "countryName", "detectedCountryCode", "createdAt", "accountStatus", ...(input.view === "directory" ? [] : ["gender", "lastLoginAt"]));
    if (search)
      base = base
        .where(FieldPath.documentId(), ">=", search)
        .where(FieldPath.documentId(), "<=", `${search}\uf8ff`);
    const query = input.cursor ? base.startAfter(input.cursor) : base;
    const totalQuery =
      input.cursor || search ? Promise.resolve(null) : this.aggregateCache.read(JSON.stringify([actorUid, "total"]), () => managementStage("total_aggregate", async () => (await base.count().get()).data().count));
    const [snapshot, total] = await Promise.all([
      managementStage("users_query", () => query.limit(limit + 1).get()),
      totalQuery,
    ]);
    const docs = snapshot.docs.slice(0, limit);
    managementCount("userDocumentsReturnedByFirestore", snapshot.docs.length);
    const emails = docs.map((doc) => doc.id);
    const authUsers = emails.length
      ? await managementStage("users_auth_batch", () => this.firebase.auth().getUsers(emails.map((email) => ({ email }))))
      : { users: [] };
    const byEmail = new Map(
      authUsers.users.map((user) => [user.email?.toLowerCase(), user]),
    );
    return {
      users: docs.map((doc) => {
        return this.presentUser(doc.id, doc.data(), byEmail.get(doc.id.toLowerCase()), input.view === "directory");
      }),
      nextCursor:
        snapshot.docs.length > limit ? docs[docs.length - 1].id : null,
      total,
    };
  }

  async detail(input?: string) {
    const email = this.targetEmail(input);
    // Independent exact lookups run together; no collection scan or extra reads.
    const [profileResult, authResult] = await Promise.allSettled([
      this.firebase.db().collection("users").doc(email).get(),
      this.firebase.auth().getUserByEmail(email),
    ]);
    if (profileResult.status === "rejected") throw profileResult.reason;
    const snapshot = profileResult.value;
    if (!snapshot.exists) throw new NotFoundException("User profile not found.");
    if (authResult.status === "rejected" && authResult.reason?.code !== "auth/user-not-found")
      throw authResult.reason;
    const auth = authResult.status === "fulfilled" ? authResult.value : undefined;
    const profile = snapshot.data()!;
    const { gender: _gender, ...user } = this.presentUser(email, profile, auth);
    return {
      ...user,
      photoURL: [profile.profilePicture, profile.avatarUrl, auth?.photoURL]
        .find((value): value is string => typeof value === "string" && !!value.trim())?.trim() || null,
      phone: auth?.phoneNumber || null,
      providers: [...new Set(auth?.providerData.map((provider) => provider.providerId) || [])],
      mfaEnrolled: auth ? !!auth.multiFactor?.enrolledFactors.length : null,
      authLastSignInAt: iso(auth?.metadata.lastSignInTime),
      lastRefreshAt: iso(auth?.metadata.lastRefreshTime),
      sessionsValidAfter: iso(auth?.tokensValidAfterTime),
      updatedAt: iso(profile.updatedAt),
    };
  }

  private targetEmail(input?: string) {
    if (typeof input !== "string" || input.length > 254 ||
        !/^[^\s/@]+@[^\s/@]+\.[^\s/@]+$/.test(input.trim()))
      throw new BadRequestException("Invalid account email.");
    return input.trim().toLowerCase();
  }

  summary(days: string = "30", actorUid = "internal") {
    if (typeof days !== "string")
      throw new BadRequestException("Invalid date range.");
    const range = Number(days);
    if (![7, 30, 90].includes(range))
      throw new BadRequestException("days must be 7, 30, or 90.");
    return this.aggregateCache.read(JSON.stringify([actorUid, "summary", range]), () => managementStage("summary", () => userManagementSummary(this.firebase.db(), range)));
  }

  async update(
    uid: string,
    change: UpdateManagedUserDto,
    actor: AuthenticatedUser,
  ) {
    if (!uid || uid.length > 128 || uid.includes("/"))
      throw new BadRequestException("Invalid user ID.");
    if (uid === actor.uid)
      throw new ForbiddenException(
        "You cannot change your own access from user management.",
      );
    if (change.disabled === undefined && change.role === undefined && change.revokeSessions !== true && change.countryCode === undefined && change.appId === undefined)
      throw new BadRequestException("No account changes supplied.");
    if ((change.appId === undefined) !== (change.appEnabled === undefined))
      throw new BadRequestException("App access requires an app and enabled state.");
    const country = change.countryCode === undefined
      ? undefined
      : Country.getCountryByCode(change.countryCode.trim().toUpperCase());
    if (change.countryCode !== undefined && !country)
      throw new BadRequestException("Invalid country.");
    const auth = this.firebase.auth();
    const target = await auth.getUser(uid);
    if (!target.email)
      throw new BadRequestException("This account has no email profile.");
    const profile = this.firebase
      .db()
      .collection("users")
      .doc(target.email.toLowerCase());
    const appId = change.appId?.trim().toLowerCase();
    const appProfile = appId
      ? profile.collection("appProfiles").doc(appId)
      : undefined;
    let suspendedAppName: string | undefined;
    const audit = this.firebase.db().collection("user_management_audit").doc();
    await audit.set({
      actor: actor.email,
      target: target.email,
      uid,
      change: { ...change },
      outcome: "pending",
      createdAt: FieldValue.serverTimestamp(),
    });
    try {
      if (change.role !== undefined) {
        await this.firebase.db().runTransaction(async (tx) => {
          const current = await tx.get(profile);
          if (!current.exists)
            throw new BadRequestException(
              "The central account profile is missing.",
            );
          tx.update(profile, {
            roles: managedRoles(current.data()?.roles, change.role!),
            updatedAt: FieldValue.serverTimestamp(),
          });
        });
      }
      if (country) {
        await profile.update({
          country: { code: country.isoCode, name: country.name },
          countryCode: country.isoCode,
          countryName: country.name,
          updatedAt: FieldValue.serverTimestamp(),
        });
      }
      if (appId && appProfile && change.appEnabled !== undefined) {
        await this.firebase.db().runTransaction(async (tx) => {
          const [profileSnapshot] = await tx.getAll(profile, appProfile);
          const appData = profileSnapshot.data()?.apps?.[appId];
          if (!profileSnapshot.exists || !appData || typeof appData !== "object")
            throw new BadRequestException("This account has no recorded profile for that app.");
          suspendedAppName = managedApps(profileSnapshot.data()?.apps).find((app) => app.id === appId)?.name || appId;
          tx.update(profile, {
            [`apps.${appId}.enabled`]: change.appEnabled,
            [`apps.${appId}.updatedAt`]: FieldValue.serverTimestamp(),
            ...(change.appEnabled === false ? { [`apps.${appId}.oauthRevokedAfter`]: Math.floor(Date.now() / 1000) } : {}),
          });
          tx.set(appProfile, {
            appId,
            enabled: change.appEnabled,
            updatedAt: FieldValue.serverTimestamp(),
            ...(change.appEnabled
              ? { restoredAt: FieldValue.serverTimestamp() }
              : { suspendedAt: FieldValue.serverTimestamp() }),
          }, { merge: true });
        });
      }
      if (suspendedAppName && change.appEnabled === false) {
        await this.resend.sendAccountSuspension({
          email: target.email,
          userName: target.displayName || target.email.split("@")[0],
          appName: suspendedAppName,
        });
      }
      if (change.disabled !== undefined)
        await auth.updateUser(uid, { disabled: change.disabled });
      if (appId && change.appEnabled === false) await this.security.revokeAppAccess(uid, appId);
      if (change.role !== undefined || change.disabled === true || change.revokeSessions === true) {
        await auth.revokeRefreshTokens(uid);
        await this.security.publishSubjectRevocation({
          uid,
          email: target.email,
          actor: actor.uid,
          reason: change.disabled ? "admin_suspended" : change.role ? "admin_role_changed" : "admin_sessions_revoked",
        });
      }
      if (change.disabled === true) {
        await this.resend.sendAccountSuspension({
          email: target.email,
          userName: target.displayName || target.email.split("@")[0],
        });
      }
      await audit.update({
        outcome: "completed",
        completedAt: FieldValue.serverTimestamp(),
      });
    } catch (error) {
      this.aggregateCache.clear();
      await audit.update({
        outcome: "failed",
        completedAt: FieldValue.serverTimestamp(),
      });
      throw error;
    }
    this.aggregateCache.clear();
    return { ok: true };
  }

  countries() {
    return Country.getAllCountries().map((country) => ({
      code: country.isoCode,
      name: country.name,
    }));
  }

  async sendVerificationEmail(uid: string, actor: AuthenticatedUser) {
    if (!uid || uid.length > 128 || uid.includes("/"))
      throw new BadRequestException("Invalid user ID.");
    if (uid === actor.uid)
      throw new ForbiddenException("You cannot send a verification email to your own account.");
    const auth = this.firebase.auth();
    const target = await auth.getUser(uid);
    if (!target.email)
      throw new BadRequestException("This account has no email address.");
    if (target.emailVerified)
      return { sent: false, verified: true };
    const profile = await this.firebase.db().collection("users").doc(target.email.toLowerCase()).get();
    if (!profile.exists)
      throw new NotFoundException("User profile not found.");
    const apps = managedApps(profile.data()?.apps);
    const oldestApp = apps.reduce<(typeof apps)[number] | undefined>((oldest, app) => {
      if (!oldest) return app;
      if (!oldest.firstSeenAt) return app;
      if (!app.firstSeenAt) return oldest;
      return Date.parse(app.firstSeenAt) < Date.parse(oldest.firstSeenAt) ? app : oldest;
    }, undefined);
    const appName = oldestApp?.name || "Chefu Technologies";
    const verificationUrl = await auth.generateEmailVerificationLink(target.email);
    await this.resend.sendAccountEmailVerification({
      email: target.email,
      userName: target.displayName || target.email.split("@")[0],
      verificationUrl,
      appName,
    });
    return { sent: true, verified: false };
  }

  async audit(cursor?: string, target?: string) {
    const email = target === undefined ? undefined : this.targetEmail(target);
    if (cursor !== undefined && typeof cursor !== "string")
      throw new BadRequestException("Invalid audit cursor.");
    if (cursor && !/^[A-Za-z0-9]{1,128}$/.test(cursor))
      throw new BadRequestException("Invalid audit cursor.");
    const collection = this.firebase.db().collection("user_management_audit");
    let query = (email ? collection.where("target", "==", email) : collection)
      .orderBy("createdAt", "desc")
      .orderBy(FieldPath.documentId(), "desc");
    if (cursor) {
      const snapshot = await this.firebase
        .db()
        .collection("user_management_audit")
        .doc(cursor)
        .get();
      if (!snapshot.exists || (email && snapshot.data()?.target !== email))
        throw new BadRequestException("Audit cursor no longer exists in this view.");
      query = query.startAfter(snapshot);
    }
    const snapshot = await query.limit(26).get();
    const docs = snapshot.docs.slice(0, 25);
    return {
      events: docs.map((doc) => ({
        id: doc.id,
        ...doc.data(),
        createdAt: iso(doc.data().createdAt),
      })),
      nextCursor: snapshot.docs.length > 25 ? docs[24].id : null,
    };
  }

  private presentUser(
    email: string,
    profile: Record<string, unknown>,
    auth?: UserRecord,
    compact = false,
  ) {
    const roles = Array.isArray(profile.roles)
      ? profile.roles.filter((role): role is string => typeof role === "string")
      : [];
    return {
      uid: auth?.uid || null,
      email,
      name:
        typeof profile.fullname === "string" && profile.fullname
          ? profile.fullname
          : auth?.displayName || email,
      roles,
      apps: managedApps(profile.apps, !compact),
      country: managedCountry(profile),
      gender: compact ? undefined : sharedGender(profile.gender) ?? null,
      verified: auth?.emailVerified ?? false,
      status: profile.accountStatus === "deleted"
        ? "Deleted"
        : !auth
        ? "Unavailable"
        : auth.disabled
          ? "Suspended"
          : auth.emailVerified
            ? "Active"
            : "Pending",
      createdAt: auth?.metadata.creationTime
        ? new Date(auth.metadata.creationTime).toISOString()
        : iso(profile.createdAt),
      lastLoginAt: compact ? undefined : iso(profile.lastLoginAt),
    };
  }
}

function iso(value: unknown): string | null {
  if (value && typeof (value as { toDate?: unknown }).toDate === "function")
    return (value as { toDate: () => Date }).toDate().toISOString();
  const parsed = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}
