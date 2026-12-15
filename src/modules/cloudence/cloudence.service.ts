import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from "@nestjs/common";
import { v2 as cloudinary } from "cloudinary";
import {
  CloudenceFoldersService,
  folderSection,
  FolderSettings,
} from "./cloudence-folders.service";
import { CloudenceNotificationsService } from "./cloudence-notifications.service";
import { CloudenceStorageEmailService } from "./cloudence-storage-email.service";
import { FieldPath, FieldValue, Transaction } from "firebase-admin/firestore";
import { createHash, randomUUID } from "node:crypto";
import sanitizeHtml from "sanitize-html";
import { CloudinaryStorageService } from "../../common/cloudinary-storage.service";
import { storeCloudenceUpload } from './cloudence-upload-storage';
import { edgeContentUrl } from './cloudence-delivery';
import { readCloudenceQuota } from './cloudence-quota';
import { assertVersionOwner, writeVersion } from './cloudence-versions';
import { CloudenceRetentionService } from './cloudence-retention.service';
import { OCR_COLLECTION } from './cloudence-ocr';
import { CloudflareR2StorageService } from "../../common/cloudflare-r2-storage.service";
import { assertCloudinaryConfigured } from "../../common/env";
import { RuntimeLimitService } from "../../common/runtime-limit.service";
import { AuthenticatedUser } from "../auth/authenticated-user";
import { FirebaseAdminService } from "../firebase-admin/firebase-admin.service";
import {
  CloudenceFileDocument,
  CloudenceFileResponse,
  CloudenceFileType,
  UpdateCloudenceFileInput,
} from "./cloudence.types";
import {
  ALLOWED_TYPES,
  AUDIT_COLLECTION,
  BLOCKED_EXTENSIONS,
  COLLECTION,
  EMAIL_REGEX,
  MAX_SHARE_RECIPIENTS,
  MAX_STORAGE_BYTES,
  QUOTA_COLLECTION,
} from "./cloudence.constants";
import { isSharingExpiredForUser } from "./cloudence-sharing";
import { findOwnedDuplicatesByHash, findOriginalDuplicate } from "./cloudence-deduplication";
import { stripImageMetadata } from "./cloudence-image-sanitizer";
import { CloudenceBillingService } from "./cloudence-billing.service";
import { assertCloudenceUploadSize, MAX_PLUS_UPLOAD_BYTES } from "./cloudence-upload-limits";
import { ClamAvScannerService } from "../../common/clamav-scanner.service";
import { assertNoSecretLeak } from "./cloudence-dlp";

type StorageQuota = Record<
  CloudenceFileType,
  { size: number; latestDate: string }
> & { used: number };

@Injectable()
export class CloudenceService {
  private readonly logger = new Logger(CloudenceService.name);
  private readonly quotaCache = new Map<
    string,
    { data: Record<string, any>; expiresAt: number }
  >();
  private readonly quotaLoads = new Map<string, Promise<StorageQuota>>();
  private readonly ownerNames = new Map<
    string,
    { name: string; avatar?: string; expiresAt: number }
  >();
  private getCachedQuota(userId: string): Record<string, any> | null {
    const entry = this.quotaCache.get(userId);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.quotaCache.delete(userId);
      return null;
    }
    return entry.data;
  }

  private setCachedQuota(
    userId: string,
    data: Record<string, any>,
    ttlMs = 30_000,
  ) {
    if (this.quotaCache.size > 5000) {
      const oldestKey = this.quotaCache.keys().next().value;
      if (oldestKey) this.quotaCache.delete(oldestKey);
    }
    this.quotaCache.set(userId, { data, expiresAt: Date.now() + ttlMs });
  }

  invalidateQuotaCache(userId: string) {
    this.quotaCache.delete(userId);
  }

  constructor(
    private readonly firebaseAdmin: FirebaseAdminService,
    private readonly runtimeLimits: RuntimeLimitService,
    private readonly cloudinaryStorage: CloudinaryStorageService,
    readonly folders: CloudenceFoldersService = new CloudenceFoldersService(
      firebaseAdmin,
    ),
    @Optional() private readonly notifications?: CloudenceNotificationsService,
    @Optional() private readonly cloudflareR2Storage?: CloudflareR2StorageService,
    @Optional() private readonly billing?: CloudenceBillingService,
    @Optional() private readonly retention?: CloudenceRetentionService,
    @Optional() private readonly malwareScanner?: ClamAvScannerService,
    @Optional() private readonly storageEmail?: CloudenceStorageEmailService,
  ) {}

  async checkUploadDuplicate(user: AuthenticatedUser, body: { sha256?: unknown; size?: unknown }) {
    if (typeof body?.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(body.sha256) ||
        typeof body.size !== 'number' || !Number.isSafeInteger(body.size) || body.size <= 0 || body.size > MAX_PLUS_UPLOAD_BYTES) {
      throw new BadRequestException('A valid SHA-256 fingerprint and file size are required.');
    }
    const file = await findOriginalDuplicate(this.firebaseAdmin.db(), user.uid, body.sha256.toLowerCase(), body.size);
    return file ? { duplicate: true, name: file.name } : { duplicate: false };
  }

  /**
   * Upload a file from a raw binary buffer (received via multipart/form-data through multer).
   * All existing security checks (magic bytes, DLP, SVG sanitisation, EXIF strip,
   * SHA-256, quota) run on the buffer directly — no base64 decode needed.
   */
  async upload(
    user: AuthenticatedUser,
    rawBuffer: Buffer,
    rawName: string,
    rawContentType: string,
    folderId?: string,
    versionOf?: string,
  ) {
    if (process.env.CLOUDENCE_UPLOAD_STORAGE === 'cloudinary') assertCloudinaryConfigured();

    const name = this.sanitizeFileName(String(rawName || "").trim());
    const contentType = String(
      rawContentType || "application/octet-stream",
    ).toLowerCase();

    if (!name) throw new BadRequestException("A valid file name is required.");
    if (!rawBuffer || rawBuffer.length === 0)
      throw new BadRequestException("A valid file is required.");

    this.assertSafeExtension(name);

    let buffer: Buffer<ArrayBufferLike> = rawBuffer as Buffer<ArrayBufferLike>;
    const entitlement = this.billing
      ? await this.billing.getEntitlement(user.uid)
      : { all: MAX_STORAGE_BYTES, plan: "free" as const, expiresAt: null };
    const { maxBytes, label } = assertCloudenceUploadSize(name, contentType, buffer.length, entitlement.plan);

    // Inspect file content magic bytes to detect disguised executables/scripts
    this.assertSafeBuffer(buffer, name, contentType);

    // DLP scan: block accidental secret, private key, and cloud credential leaks
    assertNoSecretLeak(buffer, name, contentType);

    if (!this.malwareScanner) {
      throw new ServiceUnavailableException(
        "File scanning is temporarily unavailable. Please try again later.",
      );
    }
    if (!(await this.malwareScanner.scan(rawBuffer))) {
      throw new BadRequestException(
        "The uploaded file was rejected as potentially unsafe.",
      );
    }

    // Sanitize SVG vector files against stored XSS
    const ext = this.extension(name);
    if (ext === "svg" || contentType.includes("svg")) {
      buffer = this.sanitizeSvgBuffer(buffer);
    }

    const type = this.fileType(name, contentType);
    if (type === "image" && ext !== "svg" && !contentType.includes("svg")) {
      buffer = await stripImageMetadata(buffer, maxBytes);
    }
    if (buffer.length > maxBytes) {
      throw new BadRequestException(
        `File size exceeds allowed limit (${label}).`,
      );
    }

    // Compute cryptographic SHA-256 integrity checksum
    const sha256 = createHash("sha256").update(buffer).digest("hex");
    const originalSha256 = buffer === rawBuffer ? sha256 : createHash("sha256").update(rawBuffer).digest("hex");
    const extension = this.extension(name);
    if (versionOf) {
      if (entitlement.plan !== '100gb') throw new ForbiddenException('Version history requires Pro Plus.');
      if (folderId) throw new BadRequestException('Versions keep the original file location.');
      const original = (await this.firebaseAdmin.db().collection(COLLECTION).doc(versionOf).get()).data() as CloudenceFileDocument | undefined;
      assertVersionOwner(original, user.uid);
      if (original.extension !== extension || original.type !== type) throw new BadRequestException('Choose a file with the same format as the original.');
    }
    const folderSettings = folderId ? await this.folders.read(user) : undefined;
    if (folderId) {
      this.folders.validateDestination(
        folderSettings!,
        folderSection(type),
        folderId,
      );
    }

    const [duplicate] = versionOf ? [] : await findOwnedDuplicatesByHash(
      this.firebaseAdmin.db(),
      user.uid,
      sha256,
    );
    if (duplicate) {
      // A verified repeat teaches older records their original fingerprint without trusting client claims.
      if (!duplicate.originalSha256) await this.firebaseAdmin.db().runTransaction(async tx => {
        const ref = this.firebaseAdmin.db().collection(COLLECTION).doc(duplicate.id);
        const current = (await tx.get(ref)).data() as CloudenceFileDocument | undefined;
        if (current?.ownerId === user.uid && current.sha256 === sha256 && !current.originalSha256 && !current.isDeleted && !current.isPurging)
          tx.update(ref, { originalSha256, originalSize: rawBuffer.length });
      });
      const existingFolder = folderSettings?.placements[duplicate.id];
      return {
        ...this.toResponse(this.sanitizeFileForUser(duplicate, user), user),
        ...(existingFolder ? { folderId: existingFolder } : {}),
        duplicate: true,
      };
    }

    const storageLimit = entitlement.all;
    let currentUsage = await this.getOwnedStorageBytes(user.uid);
    // A stale display cache must not reject an upload after another instance frees space.
    if (currentUsage + buffer.length > storageLimit)
      currentUsage = (await this.loadQuota(user.uid)).used;
    if (currentUsage + buffer.length > storageLimit) {
      const usedMb = (currentUsage / (1024 * 1024)).toFixed(1);
      const fileMb = (buffer.length / (1024 * 1024)).toFixed(1);
      throw new BadRequestException(
        `Storage quota of ${storageLimit / (1024 * 1024 * 1024)} GB exceeded. Current usage is ${usedMb} MB and this file is ${fileMb} MB.`,
      );
    }

    const { storageProvider, storageKey, storageUrl, storedPublicId, resourceType } =
      await storeCloudenceUpload(this.cloudflareR2Storage, this.cloudinaryStorage, {
        uid: user.uid, email: user.email, name, type, contentType, sha256, buffer,
      });

    const now = new Date().toISOString();
    const id = versionOf || `cloudence_${randomUUID()}`;
    const [ownerDetails] = await this.withOwnerProfiles([
      {
        ownerId: user.uid,
        owner: { id: user.uid, fullName: "", email: user.email },
      },
    ]);

    // Storage details remain internal; API responses use the authorized content endpoint.
    const partialDoc = {
      id,
      name,
      type,
      extension,
      url: storageUrl,
      size: buffer.length,
      ownerId: user.uid,
      owner: ownerDetails.owner,
      users: [] as string[],
      publicId: storedPublicId,
      resourceType,
      storageProvider,
      ...(storageKey ? { storageKey } : {}),
      deliveryType: "authenticated" as const,
      createdAt: now,
      updatedAt: now,
      isDeleted: false,
      sha256,
      originalSha256,
      originalSize: rawBuffer.length,
    };
    let document: CloudenceFileDocument = partialDoc;

    const db = this.firebaseAdmin.db();
    try {
      const {
        quota: committedQuota,
        previousUsed,
        transactionEntitlement,
      } = await db.runTransaction(
        async (transaction) => {
          const transactionEntitlement = this.billing
            ? await this.billing.getEntitlement(user.uid, transaction)
            : { all: MAX_STORAGE_BYTES, plan: "free" as const, expiresAt: null };
          const transactionStorageLimit = transactionEntitlement.all;
          assertCloudenceUploadSize(name, contentType, Math.max(rawBuffer.length, buffer.length), transactionEntitlement.plan);
          const quota = await this.readQuota(transaction, user.uid);
          const previousUsed = quota.used;
          if (quota.used + document.size > transactionStorageLimit) {
            throw new BadRequestException(
              `Storage quota of ${transactionStorageLimit / (1024 * 1024 * 1024)} GB exceeded.`,
            );
          }
          quota.used += document.size;
          quota[type] = {
            size: quota[type].size + document.size,
            latestDate:
              now > quota[type].latestDate ? now : quota[type].latestDate,
          };
          if (versionOf) {
            if (transactionEntitlement.plan !== '100gb') throw new ForbiddenException('Version history requires Pro Plus.');
            document = await writeVersion(db, transaction, user.uid, document);
          } else if (folderId)
            await this.folders.placeUpload(
              transaction,
              user,
              document,
              folderId,
            );
          if (!versionOf) transaction.set(db.collection(COLLECTION).doc(id), document);
          transaction.set(db.collection(QUOTA_COLLECTION).doc(user.uid), {
            ...quota,
            updatedAt: now,
          });
          return { quota, previousUsed, transactionEntitlement };
        },
      );
      this.setCachedQuota(user.uid, {
        ...committedQuota,
        ...transactionEntitlement,
      });
      void this.storageEmail?.send(user.uid, committedQuota.used, transactionEntitlement.all);
      if (
        previousUsed / transactionEntitlement.all < 0.8 &&
        committedQuota.used / transactionEntitlement.all >= 0.8
      ) {
        void this.notifications?.notifyQuotaReached(
          user.uid,
          (committedQuota.used / transactionEntitlement.all) * 100,
        );
      }
    } catch (error) {
      // A rejected commit must not leave an uploaded asset outside the file ledger.
      let cleanup: Promise<void>;
      if (storageProvider === "cloudinary") {
        cleanup = this.cloudinaryStorage.delete(
          storedPublicId,
          resourceType as "image" | "video" | "raw",
          "authenticated",
        );
      } else if (storageKey && this.cloudflareR2Storage) {
        cleanup = this.cloudflareR2Storage.delete(storageKey);
      } else {
        this.logger.error("Upload cleanup failed: fallback storage is unavailable.");
        throw error;
      }
      await cleanup
        .catch((cleanupError) =>
          this.logger.error(
            `Upload cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : cleanupError}`,
          ),
        );
      throw error;
    }

    // Fire-and-forget: audit log is observability data, not transactional.
    // Awaiting it was adding 50–200 ms to every upload response.
    void this.logAudit(user, "file.uploaded", id, {
      name,
      size: buffer.length,
      type,
      extension,
      sha256,
    }).catch((err) =>
      this.logger.warn(
        `Audit log (file.uploaded) failed: ${err instanceof Error ? err.message : err}`,
      ),
    );

    return {
      ...this.toResponse(this.sanitizeFileForUser(document, user), user),
      ...(folderId ? { folderId } : {}),
    };
  }

  async list(
    user: AuthenticatedUser,
    input: {
      type?: string;
      types?: string;
      search?: string;
      sort?: string;
      limit?: number;
      section?: string;
      folderId?: string;
      offset?: number;
    },
  ) {
    const collection = this.firebaseAdmin.db().collection(COLLECTION);
    const rawSearch = String(input?.search || "").slice(0, 100);
    const search = rawSearch
      .replace(/[\x00-\x1F\x7F]/g, "")
      .trim()
      .toLowerCase();
    const type = String(input?.type || "").trim();
    const typesInput = String(input?.types || "").trim();
    const targetTypes = typesInput
      ? typesInput
          .split(",")
          .map((t) => t.trim().toLowerCase())
          .filter(Boolean)
      : type && type !== "all"
        ? [type.toLowerCase()]
        : [];

    const limit = Math.min(Math.max(Number(input?.limit || 100), 1), 100);
    if (!Number.isSafeInteger(limit))
      throw new BadRequestException("Invalid file limit.");
    const { field, direction } = this.resolveSort(input?.sort);

    const userEmail = (user.email || "").toLowerCase().trim();

    // Fetch batch with limit * 2 (capped at 200) to ensure soft-deleted or non-matching records do not starve results
    const fetchLimit = Math.min(limit * 2, 200);
    if (input.section) this.folders.assertSection(input.section);
    if (input.folderId && !input.section)
      throw new BadRequestException(
        "A section is required when browsing folders.",
      );
    const settingsPromise = input.section
      ? this.folders.read(user)
      : Promise.resolve(undefined);
    let settings: FolderSettings | undefined;
    let selectedSnapshots: {
      data(): FirebaseFirestore.DocumentData | undefined;
    }[];
    let nextOffset: number | undefined;
    if (input.folderId) {
      settings = await settingsPromise;
      this.folders.validateDestination(
        settings!,
        input.section!,
        input.folderId,
      );
      const offset = input.offset ?? 0;
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > 5000)
        throw new BadRequestException("Invalid folder page.");
      const ids = Object.entries(settings!.placements)
        .filter(([, folderId]) => folderId === input.folderId)
        .map(([id]) => id)
        .sort();
      const selected = ids.slice(offset, offset + limit);
      selectedSnapshots = selected.length
        ? await this.firebaseAdmin
            .db()
            .getAll(...selected.map((id) => collection.doc(id)))
        : [];
      if (ids.length > offset + limit) nextOffset = offset + limit;
    } else {
      // Query owned files with fallback if composite index is pending
      const ownedPromise = collection
        .where("ownerId", "==", user.uid)
        .where("isDeleted", "==", false)
        .orderBy(field, direction)
        .limit(fetchLimit)
        .get()
        .catch((err) => {
          this.logger.warn(
            `Indexed owned query failed (falling back to simple query): ${err instanceof Error ? err.message : err}`,
          );
          return collection
            .where("ownerId", "==", user.uid)
            .limit(fetchLimit)
            .get();
        });

      // Query shared files: normalize email to lowercase, with graceful fallback to standard single-field
      // array-contains index if the multi-field composite index (users + isDeleted + order) is not built in Firestore.
      const sharedPromise = collection
        .where("users", "array-contains", userEmail)
        .where("isDeleted", "==", false)
        .orderBy(field, direction)
        .limit(fetchLimit)
        .get()
        .catch((err) => {
          this.logger.warn(
            `Indexed shared query failed (falling back to standard index): ${err instanceof Error ? err.message : err}`,
          );
          return collection
            .where("users", "array-contains", userEmail)
            .limit(fetchLimit)
            .get();
        });

      const [ownedSnapshot, sharedSnapshot, folderSettings] = await Promise.all(
        [ownedPromise, sharedPromise, settingsPromise],
      );
      settings = folderSettings;
      selectedSnapshots = [...ownedSnapshot.docs, ...sharedSnapshot.docs];
    }

    const now = new Date();
    // O(N) deduplication using Map instead of O(N^2) findIndex
    const uniqueFiles = new Map<string, CloudenceFileDocument>();
    for (const doc of selectedSnapshots) {
      const data = doc.data() as CloudenceFileDocument;
      if (!data) continue;
      if (!uniqueFiles.has(data.id)) {
        uniqueFiles.set(data.id, data);
      }
    }

    const documents: CloudenceFileDocument[] = [];
    const accessCache = new Map();
    for (const file of uniqueFiles.values()) {
      if (file.isDeleted) continue; // Safety guard if fallback query was used
      const direct = file.ownerId === user.uid || (userEmail && file.users.some(email => email.trim().toLowerCase() === userEmail) && !isSharingExpiredForUser(file, userEmail, now.getTime()));
      if (!direct) {
        if (!input.folderId) continue;
        try { await this.folders.readable(file, user, undefined, accessCache); }
        catch (error) {
          if (error instanceof ForbiddenException || error instanceof NotFoundException) continue;
          throw error;
        }
      }
      if (input.section && folderSection(file.type) !== input.section) continue;
      if (targetTypes.length && !targetTypes.includes(file.type)) continue;
      if (search && !file.name.toLowerCase().includes(search)) continue;
      documents.push(file);
    }

    // Sort according to requested sort order
    documents.sort((left, right) =>
      this.compareFiles(left, right, field, direction),
    );
    const filesWithOwners = await this.withOwnerProfiles(
      documents.slice(0, limit),
    );
    const sliced = filesWithOwners.map((file) => ({
      ...this.toResponse(this.sanitizeFileForUser(file, user), user),
      ...(settings ? { folderId: settings.placements[file.id] || null } : {}),
    }));

    return {
      total: sliced.length,
      documents: sliced,
      ...(settings
        ? {
            folders: settings.folders.filter(
              (folder) => folder.section === input.section,
            ),
            nextOffset,
          }
        : {}),
    };
  }

  async sharedWithMe(user: AuthenticatedUser, cursor?: string, folderCursor?: string) {
    if (cursor && !/^[a-zA-Z0-9_-]{1,128}$/.test(cursor)) throw new BadRequestException("Invalid shared files page.");
    const email = user.email?.trim().toLowerCase();
    if (!email) return { documents: [], nextCursor: null, sharedFolders: [], nextFolderCursor: null };
    let query = this.firebaseAdmin.db().collection(COLLECTION)
      .where("users", "array-contains", email).orderBy(FieldPath.documentId()).limit(101);
    if (cursor) query = query.startAfter(cursor);
    const [snapshot, folderPage] = await Promise.all([query.get(), this.folders.received(user, folderCursor)]);
    const page = snapshot.docs.slice(0, 100);
    const readable = page.flatMap(doc => {
      const file = doc.data() as CloudenceFileDocument;
      if (file.ownerId === user.uid || file.versionParentId || file.isPurging) return [];
      try { this.folders.assertReadable(file, user); }
      catch (error) {
        if (error instanceof NotFoundException || error instanceof ForbiddenException) return [];
        throw error;
      }
      return [file];
    });
    const files = await this.withOwnerProfiles(readable);
    return {
      documents: files.map(file => ({
        ...this.toResponse(this.sanitizeFileForUser(file, user), user),
        shareExpiresAt: Object.prototype.hasOwnProperty.call(file.shareExpiresAtByUser ?? {}, email)
          ? file.shareExpiresAtByUser![email] ?? undefined : file.shareExpiresAt,
      })),
      // Advance by scanned records even if every share on the page expired.
      nextCursor: snapshot.docs.length > 100 ? page[page.length - 1].id : null,
      sharedFolders: folderPage.folders,
      nextFolderCursor: folderPage.nextFolderCursor,
    };
  }

  async sharedFolderFiles(user: AuthenticatedUser, id: string, cursor?: string) {
    if (cursor && !/^[a-zA-Z0-9_-]{1,128}$/.test(cursor)) throw new BadRequestException('Invalid shared files page.');
    const source = await this.folders.resolve(user, id);
    if (!source.shared) throw new NotFoundException('Shared folder was not found.');
    const ids = Object.entries(source.settings.placements).filter(([fileId, folderId]) => folderId === id && (!cursor || fileId > cursor)).map(([fileId]) => fileId).sort();
    const page = ids.slice(0, 100);
    const snapshots = page.length ? await this.firebaseAdmin.db().getAll(...page.map(fileId => this.firebaseAdmin.db().collection(COLLECTION).doc(fileId))) : [];
    const readable = snapshots.flatMap(snapshot => {
      const file = snapshot.data() as CloudenceFileDocument | undefined;
      return file && file.ownerId === source.ownerId && !file.isDeleted && !file.versionParentId && !file.isPurging && folderSection(file.type) === source.folder.section ? [file] : [];
    });
    const files = await this.withOwnerProfiles(readable);
    return {
      documents: files.map(file => ({ ...this.toResponse(this.sanitizeFileForUser(file, user), user), shareExpiresAt: undefined })),
      nextCursor: ids.length > 100 ? page[page.length - 1] : null,
      sharedFolders: [], nextFolderCursor: null,
      sharedFolder: this.folders.sharedResponse(source.folder, source.ownerId),
    };
  }

  private resolveSort(value?: string): {
    field: "createdAt" | "name" | "size";
    direction: "asc" | "desc";
  } {
    const [field, direction] = String(value || "$createdAt-desc").split("-");
    if (
      (field === "$createdAt" || field === "name" || field === "size") &&
      (direction === "asc" || direction === "desc")
    ) {
      return { field: field === "$createdAt" ? "createdAt" : field, direction };
    }
    return { field: "createdAt", direction: "desc" };
  }

  private compareFiles(
    left: CloudenceFileDocument,
    right: CloudenceFileDocument,
    field: "createdAt" | "name" | "size",
    direction: "asc" | "desc",
  ) {
    const leftValue = left[field];
    const rightValue = right[field];
    const comparison =
      typeof leftValue === "number" && typeof rightValue === "number"
        ? leftValue - rightValue
        : String(leftValue).localeCompare(String(rightValue));
    return direction === "asc" ? comparison : -comparison;
  }

  async update(
    user: AuthenticatedUser,
    id: string,
    input: UpdateCloudenceFileInput,
  ) {
    const ref = this.firebaseAdmin.db().collection(COLLECTION).doc(id);
    const snapshot = await ref.get();
    const file = snapshot.data() as CloudenceFileDocument | undefined;
    // Determine the intent so the error message is meaningful to the caller.
    const changesRecipients =
      input.users !== undefined ||
      input.addUsers !== undefined ||
      input.removeUsers !== undefined;
    const action =
      changesRecipients ||
      input.shareExpiresAt !== undefined ||
      input.userExpiration !== undefined
        ? "share"
        : "rename";
    if (
      input.users !== undefined &&
      (input.addUsers !== undefined || input.removeUsers !== undefined)
    ) {
      throw new BadRequestException(
        "Use either a complete recipient list or recipient additions/removals.",
      );
    }
    this.assertCanEdit(file, user, action);

    let name = file!.name;
    if (input.name !== undefined) {
      name = this.sanitizeFileName(String(input.name));
      if (!name) throw new BadRequestException("File name is required.");
      this.assertSafeExtension(name);
      if (this.extension(name) !== file!.extension) {
        throw new BadRequestException(
          "Renaming a file cannot change its format. Keep the original file extension.",
        );
      }
    }

    let users = file!.users;
    let shareExpiresAt = file!.shareExpiresAt;

    const normalizeRecipients = (value: unknown): string[] => {
      if (!Array.isArray(value))
        throw new BadRequestException(
          "Recipients must be a list of email addresses.",
        );
      const emails = value
        .map(String)
        .map((email) => email.trim().toLowerCase())
        .filter(Boolean);
      for (const email of emails)
        if (!EMAIL_REGEX.test(email))
          throw new BadRequestException(
            `"${email}" is not a valid email address.`,
          );
      return [
        ...new Set(
          emails.filter((email) => email !== user.email.trim().toLowerCase()),
        ),
      ];
    };
    const additions =
      input.addUsers !== undefined ? normalizeRecipients(input.addUsers) : [];
    const removals =
      input.removeUsers !== undefined
        ? normalizeRecipients(input.removeUsers)
        : [];
    if (changesRecipients || input.userExpiration !== undefined) {
      // Rate limit: max 30 share operations per minute per user
      const rateLimit = await this.runtimeLimits.reserve({
        collection: "cloudence_share_limits",
        key: user.uid,
        limit: 30,
        windowMs: 60 * 1000,
      });
      if (rateLimit.limited) {
        throw new BadRequestException(
          "Too many share requests. Please wait a moment before trying again.",
        );
      }

      if (input.users !== undefined) users = normalizeRecipients(input.users);
    }

    if (input.shareExpiresAt !== undefined) {
      if (input.shareExpiresAt && isNaN(Date.parse(input.shareExpiresAt))) {
        throw new BadRequestException(
          "shareExpiresAt must be a valid ISO date string.",
        );
      }
      shareExpiresAt = input.shareExpiresAt
        ? new Date(input.shareExpiresAt).toISOString()
        : undefined;
      if (shareExpiresAt && Date.parse(shareExpiresAt) <= Date.now()) {
        throw new BadRequestException(
          "Sharing expiration must be in the future.",
        );
      }
    }

    let userExpiration: { email: string; expiresAt: string | null } | undefined;
    if (input.userExpiration !== undefined) {
      const email = String(input.userExpiration?.email ?? "")
        .trim()
        .toLowerCase();
      const value = input.userExpiration?.expiresAt;
      if (!EMAIL_REGEX.test(email)) {
        throw new BadRequestException("Choose a valid collaborator email.");
      }
      if (value !== null && typeof value !== "string") {
        throw new BadRequestException("Expiration must be a date or null.");
      }
      let expiresAt: string | null = null;
      if (value) {
        const timestamp = Date.parse(value);
        if (!Number.isFinite(timestamp)) {
          throw new BadRequestException(
            "User expiration must be a valid ISO date string.",
          );
        }
        if (timestamp <= Date.now()) {
          throw new BadRequestException(
            "Sharing expiration must be in the future.",
          );
        }
        expiresAt = new Date(timestamp).toISOString();
      }
      userExpiration = { email, expiresAt };
    }

    const [updated] = await this.withOwnerProfiles([
      {
        ...file!,
        name,
        users,
        shareExpiresAt,
        updatedAt: new Date().toISOString(),
      },
    ]);
    const { saved, previousUsers } = await this.firebaseAdmin
      .db()
      .runTransaction(async (transaction) => {
        const current = (await transaction.get(ref)).data() as
          CloudenceFileDocument | undefined;
        this.assertCanEdit(current, user, action);
        const previousUsers = [...(current!.users || [])];
        const nextUsers =
          input.users !== undefined
            ? users
            : [...new Set([...current!.users, ...additions])].filter(
                (email) => !removals.includes(email),
              );
        if (
          userExpiration &&
          !nextUsers.some(
            (email) => email.trim().toLowerCase() === userExpiration!.email,
          )
        ) {
          throw new BadRequestException(
            "This collaborator no longer has access to the file.",
          );
        }
        if (changesRecipients && nextUsers.length > MAX_SHARE_RECIPIENTS) {
          throw new BadRequestException(
            `A file can be shared with a maximum of ${MAX_SHARE_RECIPIENTS} users.`,
          );
        }
        const shareExpiresAtByUser = Object.fromEntries(
          Object.entries(current!.shareExpiresAtByUser ?? {}).filter(
            ([email]) =>
              nextUsers.some(
                (recipient) => recipient.trim().toLowerCase() === email,
              ),
          ),
        ) as Record<string, string | null>;
        if (userExpiration) {
          shareExpiresAtByUser[userExpiration.email] = userExpiration.expiresAt;
        }
        const next = {
          ...current!,
          owner: updated.owner,
          ...(input.name !== undefined ? { name } : {}),
          ...(changesRecipients ? { users: nextUsers } : {}),
          ...(input.shareExpiresAt !== undefined
            ? { shareExpiresAt: shareExpiresAt || FieldValue.delete() }
            : {}),
          shareExpiresAtByUser,
          updatedAt: updated.updatedAt,
        };
        transaction.update(ref, next);
        return {
          saved: {
            ...next,
            shareExpiresAt:
              input.shareExpiresAt !== undefined
                ? shareExpiresAt
                : current!.shareExpiresAt,
            shareExpiresAtByUser,
          } as CloudenceFileDocument,
          previousUsers,
        };
      });

    // Fire-and-forget audit writes — observability only, not transactional
    if (input.name !== undefined && name !== file!.name) {
      void this.logAudit(user, "file.renamed", id, {
        oldName: file!.name,
        newName: name,
      }).catch((err) =>
        this.logger.warn(
          `Audit log (file.renamed) failed: ${err instanceof Error ? err.message : err}`,
        ),
      );
    }
    if (changesRecipients || userExpiration) {
      void this.logAudit(user, "file.shared", id, {
        previousUsers: file!.users,
        updatedUsers: saved.users,
        shareExpiresAt,
        ...(userExpiration ? { userExpiration } : {}),
      }).catch((err) =>
        this.logger.warn(
          `Audit log (file.shared) failed: ${err instanceof Error ? err.message : err}`,
        ),
      );
      const previousUserSet = new Set(previousUsers);
      const nextUserSet = new Set(saved.users);
      const addedUsers = saved.users.filter(
        (email) => !previousUserSet.has(email),
      );
      const removedUsers = previousUsers.filter(
        (email) => !nextUserSet.has(email),
      );
      if (addedUsers.length) {
        void this.notifications?.notifyCollaboratorAccessChanged(
          addedUsers,
          saved.name,
          true,
        );
      }
      if (removedUsers.length) {
        void this.notifications?.notifyCollaboratorAccessChanged(
          removedUsers,
          saved.name,
          false,
        );
      }
    }

    return this.toResponse(this.sanitizeFileForUser(saved, user), user);
  }

  async remove(user: AuthenticatedUser, id: string) {
    if (this.retention) {
      const result = await this.retention.trash(user, id);
      this.invalidateQuotaCache(user.uid);
      void this.logAudit(user, 'file.deleted', id, { recoveryDays: result.recoveryDays, softDelete: true });
      return result;
    }
    const ref = this.firebaseAdmin.db().collection(COLLECTION).doc(id);
    const file = await this.firebaseAdmin
      .db()
      .runTransaction(async (transaction) => {
        const current = (await transaction.get(ref)).data() as
          CloudenceFileDocument | undefined;
        if (!current) throw new NotFoundException("File was not found.");
        if (current.ownerId !== user.uid) {
          throw new ForbiddenException(
            "You cannot delete this file because you are not its owner. Only the owner can delete it.",
          );
        }
        if (current.isDeleted) return current;
        const quota = await this.readQuota(transaction, current.ownerId);
        const now = new Date().toISOString();
        quota.used = Math.max(0, quota.used - current.size);
        quota[current.type] = {
          ...quota[current.type],
          size: Math.max(0, quota[current.type].size - current.size),
        };
        await this.folders.removePlacement(transaction, user, id);
        transaction.delete(this.firebaseAdmin.db().collection(OCR_COLLECTION).doc(id));
        transaction.set(ref, {
          ...current,
          isDeleted: true,
          deletedAt: now,
          deletedBy: user.uid,
          storageDeletionStatus: "pending",
          updatedAt: now,
        });
        transaction.set(
          this.firebaseAdmin
            .db()
            .collection(QUOTA_COLLECTION)
            .doc(current.ownerId),
          { ...quota, updatedAt: now },
        );
        return { ...current, isDeleted: true, storageDeletionStatus: "pending" as const };
      });
    this.invalidateQuotaCache(file.ownerId);

    if (file.storageDeletionStatus !== "complete") {
      try {
        await this.deleteStorageObject(file);
        const storageDeletedAt = new Date().toISOString();
        await ref.set(
          { storageDeletionStatus: "complete", storageDeletedAt },
          { merge: true },
        );
      } catch (error) {
        this.logger.error(
          `Storage cleanup failed for deleted file ${id}: ${error instanceof Error ? error.message : error}`,
        );
        throw new ServiceUnavailableException(
          "The file is removed from Cloudence, but storage cleanup is pending. Retry deletion to complete cleanup.",
        );
      }
    }

    // Fire-and-forget audit — observability, not transactional
    void this.logAudit(user, "file.deleted", id, {
      name: file!.name,
      size: file!.size,
      publicId: file!.publicId,
      softDelete: true,
    }).catch((err) =>
      this.logger.warn(
        `Audit log (file.deleted) failed: ${err instanceof Error ? err.message : err}`,
      ),
    );

    return { status: "success" };
  }

  private deleteStorageObject(file: CloudenceFileDocument): Promise<void> {
    if (file.storageProvider === "r2") {
      if (!file.storageKey || !this.cloudflareR2Storage) {
        throw new ServiceUnavailableException(
          "Cloudflare R2 file storage is unavailable for cleanup.",
        );
      }
      return this.cloudflareR2Storage.delete(file.storageKey);
    }
    if (!file.publicId) {
      throw new ServiceUnavailableException(
        "The file has no provider storage reference for cleanup.",
      );
    }
    const resourceType =
      file.resourceType === "image" ||
      file.resourceType === "video" ||
      file.resourceType === "raw"
        ? file.resourceType
        : "raw";
    const deliveryType =
      file.deliveryType === "authenticated" ? "authenticated" : "upload";
    return this.cloudinaryStorage.delete(
      file.publicId,
      resourceType,
      deliveryType,
    );
  }

  private async readQuota(
    transaction: Transaction,
    userId: string,
    initialize = false,
  ): Promise<StorageQuota> {
    const quota = await readCloudenceQuota(this.firebaseAdmin.db(), transaction, userId);
    if (initialize) transaction.set(this.firebaseAdmin.db().collection(QUOTA_COLLECTION).doc(userId), { ...quota, updatedAt: new Date().toISOString() });
    return quota;

  }

  private async loadQuota(userId: string): Promise<StorageQuota> {
    const existing = this.quotaLoads.get(userId);
    if (existing) return existing;
    const db = this.firebaseAdmin.db();
    const pending = db
      .runTransaction((transaction) =>
        this.readQuota(transaction, userId, true),
      )
      .finally(() => this.quotaLoads.delete(userId));
    this.quotaLoads.set(userId, pending);
    return pending;
  }

  async usage(user: AuthenticatedUser) {
    const cached = this.getCachedQuota(user.uid);
    const entitlement = this.billing
      ? await this.billing.getEntitlement(user.uid)
      : { all: MAX_STORAGE_BYTES, plan: "free" as const, expiresAt: null };
    const quota = cached || await this.loadQuota(user.uid);
    const result = {
      ...quota,
      used: Number(quota.used) || 0,
      ...entitlement,
    };
    if (!cached) this.setCachedQuota(user.uid, result);
    void this.storageEmail?.send(user.uid, Number(result.used), entitlement.all);
    return result;
  }

  async getOwnedStorageBytes(userId: string): Promise<number> {
    // Only the preliminary check can use a cache; the upload commit enforces quota transactionally.
    const cached = this.getCachedQuota(userId);
    if (cached) return Number(cached.used) || 0;
    return (await this.loadQuota(userId)).used;
  }

  private contentUrl(id: string, download = false): string {
    const base =
      process.env.PUBLIC_API_BASE_URL ||
      process.env.RENDER_EXTERNAL_URL ||
      "https://api.chefu.co.za";
    const url = new URL(
      `/cloudence/files/${encodeURIComponent(id)}/content`,
      base,
    );
    if (download) url.searchParams.set("download", "1");
    return url.toString();
  }

  private async readableFile(
    user: AuthenticatedUser,
    id: string,
    versionId?: string,
  ): Promise<CloudenceFileDocument> {
    const file = (
      await this.firebaseAdmin.db().collection(COLLECTION).doc(id).get()
    ).data() as CloudenceFileDocument | undefined;
    if (!file || file.isDeleted)
      throw new NotFoundException("File was not found.");
    const isOwner = file.ownerId === user.uid;
    await this.folders.readable(file, user);
    if (file.deliveryType !== "authenticated") {
      throw new ServiceUnavailableException(
        "This file is awaiting protected-storage migration.",
      );
    }
    if (versionId) {
      if (!isOwner || !file.versions?.includes(versionId) || (await this.billing?.getEntitlement(user.uid))?.plan !== '100gb') throw new ForbiddenException('Version access requires the owner and Pro Plus.');
      const version = (await this.firebaseAdmin.db().collection(COLLECTION).doc(versionId).get()).data() as CloudenceFileDocument | undefined;
      if (!version || version.versionParentId !== id || version.ownerId !== user.uid || version.isPurging || version.storageDeletionStatus === 'complete') throw new NotFoundException('Version was not found.');
      return version;
    }
    return file;
  }

  async getDownloadUrl(user: AuthenticatedUser, id: string, versionId?: string) {
    const file = await this.readableFile(user, id, versionId);
    const url = new URL(edgeContentUrl({ ...file, id }, true) ?? this.contentUrl(id, true));
    if (versionId) url.searchParams.set('version', versionId);
    // This is an authenticated API URL, not a bearer link to Cloudinary.
    return {
      downloadUrl: url.toString(),
      name: file.name,
      sha256: file.sha256,
      size: file.size,
    };
  }

  async getDeliveryGrant(user: AuthenticatedUser, id: string, preview: boolean, versionId?: string) {
    const file = await this.readableFile(user, id, versionId);
    if (file.storageProvider !== 'r2' || !file.storageKey) throw new NotFoundException('R2 file was not found.');
    if (preview && file.type !== 'image') throw new NotFoundException('No image preview is available.');
    return { key: file.storageKey, name: file.name };
  }

  async openContent(
    user: AuthenticatedUser,
    id: string,
    options: { range?: string; preview?: boolean; signal?: AbortSignal; versionId?: string } = {},
  ) {
    const file = await this.readableFile(user, id, options.versionId);
    if (options.range && !/^bytes=(?:\d+-\d*|-\d+)$/.test(options.range))
      throw new BadRequestException("Only a single byte range is supported.");
    if (file.storageProvider === "r2") {
      if (!file.storageKey || !this.cloudflareR2Storage) {
        throw new ServiceUnavailableException(
          "Cloudflare R2 file storage is unavailable.",
        );
      }
      if (options.preview && file.type !== "image") {
        throw new NotFoundException("No image preview is available.");
      }
      const upstream = await this.cloudflareR2Storage.openContent(
        file.storageKey,
        { range: options.range, signal: options.signal },
      );
      return { file, upstream };
    }
    const resourceType = file.resourceType as "image" | "video" | "raw";
    if (!["image", "video", "raw"].includes(resourceType))
      throw new ServiceUnavailableException("Unsupported storage resource.");
    if (options.preview && (resourceType !== "image" || file.type !== "image"))
      throw new NotFoundException("No image preview is available.");
    const storageUrl = cloudinary.url(file.publicId, {
      sign_url: true,
      secure: true,
      type: "authenticated",
      resource_type: resourceType,
      ...(resourceType !== "raw"
        ? { format: options.preview ? "png" : file.extension }
        : {}),
      ...(options.preview
        ? { width: 160, height: 160, crop: "thumb", quality: "auto" }
        : {}),
    });
    const upstream = await fetch(storageUrl, {
      headers: {
        "Accept-Encoding": "identity",
        ...(options.range ? { Range: options.range } : {}),
      },
      signal: options.signal,
      redirect: "error",
    });
    if (!upstream.ok && upstream.status !== 416) {
      await upstream.body?.cancel();
      throw new ServiceUnavailableException(
        "File content could not be loaded. Please try again.",
      );
    }
    return { file, upstream };
  }

  private assertSafeBuffer(
    buffer: Buffer<ArrayBufferLike>,
    name: string,
    contentType: string,
  ) {
    if (buffer.length < 2) return;

    // 1. Windows PE / DOS Executables (MZ)
    if (buffer[0] === 0x4d && buffer[1] === 0x5a) {
      throw new BadRequestException(
        "Executable files (Windows PE/DOS binary) are blocked for security reasons.",
      );
    }

    // 2. Linux / Unix ELF Executables (\x7FELF)
    if (
      buffer.length >= 4 &&
      buffer[0] === 0x7f &&
      buffer[1] === 0x45 &&
      buffer[2] === 0x4c &&
      buffer[3] === 0x46
    ) {
      throw new BadRequestException(
        "Executable files (Linux ELF binary) are blocked for security reasons.",
      );
    }

    // 3. Mach-O Binaries (macOS binaries)
    if (buffer.length >= 4) {
      const isMachO =
        (buffer[0] === 0xfe &&
          buffer[1] === 0xed &&
          buffer[2] === 0xfa &&
          (buffer[3] === 0xce || buffer[3] === 0xcf)) ||
        (buffer[0] === 0xcf &&
          buffer[1] === 0xfa &&
          buffer[2] === 0xed &&
          buffer[3] === 0xfe) ||
        (buffer[0] === 0xce &&
          buffer[1] === 0xfa &&
          buffer[2] === 0xed &&
          buffer[3] === 0xfe) ||
        (buffer[0] === 0xca &&
          buffer[1] === 0xfe &&
          buffer[2] === 0xba &&
          buffer[3] === 0xbe);
      if (isMachO) {
        throw new BadRequestException(
          "Executable files (Mach-O binary) are blocked for security reasons.",
        );
      }
    }

    // 4. Shell / Script shebang headers (#!/...)
    if (buffer[0] === 0x23 && buffer[1] === 0x21) {
      throw new BadRequestException(
        "Script files (shebang interpreter header) are blocked for security reasons.",
      );
    }

    // 5. PHP tags in binary or text
    const headerSample = buffer
      .subarray(0, Math.min(buffer.length, 512))
      .toString("utf8");
    if (/<\?(?:php|=)/i.test(headerSample)) {
      throw new BadRequestException(
        "Server-side script files (PHP) are blocked for security reasons.",
      );
    }

    // 6. Format integrity checks (ensure image/pdf files actually match claimed format)
    const ext = this.extension(name);
    if (ext === "pdf" || contentType.includes("pdf")) {
      const pdfHeader = buffer
        .subarray(0, Math.min(buffer.length, 1024))
        .toString("ascii");
      if (!pdfHeader.includes("%PDF-")) {
        throw new BadRequestException(
          "Invalid PDF file format. Missing PDF signature.",
        );
      }
    } else if (ext === "png" || contentType === "image/png") {
      if (
        buffer.length < 8 ||
        buffer[0] !== 0x89 ||
        buffer[1] !== 0x50 ||
        buffer[2] !== 0x4e ||
        buffer[3] !== 0x47
      ) {
        throw new BadRequestException(
          "Invalid PNG file format. Missing PNG signature.",
        );
      }
    } else if (
      ext === "jpg" ||
      ext === "jpeg" ||
      contentType === "image/jpeg"
    ) {
      if (
        buffer.length < 3 ||
        buffer[0] !== 0xff ||
        buffer[1] !== 0xd8 ||
        buffer[2] !== 0xff
      ) {
        throw new BadRequestException(
          "Invalid JPEG file format. Missing JPEG signature.",
        );
      }
    } else if (ext === "gif" || contentType === "image/gif") {
      const gifHeader = buffer.subarray(0, 4).toString("ascii");
      if (gifHeader !== "GIF8") {
        throw new BadRequestException(
          "Invalid GIF file format. Missing GIF signature.",
        );
      }
    } else if (["docx", "xlsx", "pptx", "zip"].includes(ext)) {
      // 7. Microsoft Office & ZIP archive signature check (PK\x03\x04 or PK\x05\x06)
      if (
        buffer.length < 4 ||
        buffer[0] !== 0x50 ||
        buffer[1] !== 0x4b ||
        (buffer[2] !== 0x03 && buffer[2] !== 0x05 && buffer[2] !== 0x07)
      ) {
        throw new BadRequestException(
          `Invalid ${ext.toUpperCase()} file format. File is missing the standard PK archive header.`,
        );
      }
    }
  }

  private sanitizeSvgBuffer(
    buffer: Buffer<ArrayBufferLike>,
  ): Buffer<ArrayBufferLike> {
    const rawSvg = buffer.toString("utf8");
    const cleanSvg = sanitizeHtml(rawSvg, {
      allowedTags: [
        "svg",
        "g",
        "path",
        "circle",
        "rect",
        "line",
        "polyline",
        "polygon",
        "ellipse",
        "text",
        "tspan",
        "defs",
        "linearGradient",
        "radialGradient",
        "stop",
        "clipPath",
        "pattern",
        "mask",
        "use",
        "symbol",
        "title",
        "desc",
      ],
      allowedAttributes: {
        "*": [
          "id",
          "class",
          "style",
          "fill",
          "fill-rule",
          "fill-opacity",
          "stroke",
          "stroke-width",
          "stroke-linecap",
          "stroke-linejoin",
          "stroke-dasharray",
          "stroke-opacity",
          "width",
          "height",
          "viewBox",
          "xmlns",
          "cx",
          "cy",
          "r",
          "rx",
          "ry",
          "x",
          "y",
          "x1",
          "y1",
          "x2",
          "y2",
          "dx",
          "dy",
          "d",
          "points",
          "transform",
          "opacity",
          "font-size",
          "font-family",
          "font-weight",
          "text-anchor",
        ],
      },
      disallowedTagsMode: "discard",
    });
    return Buffer.from(cleanSvg, "utf8") as Buffer<ArrayBufferLike>;
  }

  private sanitizeFileName(rawName: string): string {
    if (!rawName) return "unnamed";
    let sanitized = rawName
      .replace(/\0/g, "") // remove null bytes
      .replace(/[\u202A-\u202E\u2066-\u2069\u200B-\u200D\uFEFF]/g, "") // strip RTLO, directional marks, and zero-width spaces
      .replace(/<[^>]*>/g, "") // strip html tags
      .replace(/\.\.+[/\\]/g, "") // strip path traversal sequences
      .replace(/[/\\]+/g, "_") // sanitize path separators
      .replace(/[\x00-\x1F\x7F]/g, "") // strip non-printable control characters
      .trim();

    if (!sanitized || sanitized === "." || sanitized === "..") {
      sanitized = "file";
    }

    if (sanitized.length > 255) {
      const ext = this.extension(sanitized);
      const base = sanitized.slice(0, 255 - (ext ? ext.length + 1 : 0));
      sanitized = ext ? `${base}.${ext}` : base;
    }

    return sanitized;
  }

  private assertSafeExtension(name: string) {
    const ext = this.extension(name);
    if (BLOCKED_EXTENSIONS.has(ext)) {
      throw new BadRequestException(
        `Files with .${ext} extension are blocked for security reasons (executable and script files are not permitted).`,
      );
    }
  }

  private async withOwnerProfiles<
    T extends Pick<CloudenceFileDocument, "ownerId" | "owner">,
  >(files: T[]): Promise<T[]> {
    if (!files.length) return files;

    // Resolve each owner once per request, including owners of shared files.
    const allOwners = [
      ...new Map(files.map((file) => [file.ownerId, file.owner])).entries(),
    ];
    const cachedProfiles = new Map<string, { name: string; avatar?: string }>();
    const owners = allOwners.filter(([uid, owner]) => {
      const key = `${uid}:${owner.email.trim().toLowerCase()}`;
      const cached = this.ownerNames.get(key);
      if (cached && cached.expiresAt > Date.now()) {
        cachedProfiles.set(uid, {
          name: cached.name,
          ...(cached.avatar ? { avatar: cached.avatar } : {}),
        });
        return false;
      }
      this.ownerNames.delete(key);
      return true;
    });
    const emails = [
      ...new Set(
        owners
          .map(([, owner]) => owner.email.trim().toLowerCase())
          .filter(Boolean),
      ),
    ];
    const profiles = new Map<string, Record<string, unknown>>();
    try {
      if (emails.length) {
        const db = this.firebaseAdmin.db();
        const snapshots = await db.getAll(
          ...emails.map((email) => db.collection("users").doc(email)),
        );
        snapshots.forEach((snapshot, index) =>
          profiles.set(emails[index], snapshot.data() || {}),
        );
      }
    } catch (error) {
      this.logger.warn(
        `Owner profile lookup failed: ${error instanceof Error ? error.message : error}`,
      );
    }

    const text = (value: unknown) =>
      typeof value === "string" ? value.trim() : "";
    const secureAvatarUrl = (value: unknown) => {
      const candidate = text(value);
      if (!candidate) return undefined;
      try {
        const url = new URL(candidate);
        return url.protocol === "https:" ? url.toString() : undefined;
      } catch {
        return undefined;
      }
    };
    const ownerProfiles = new Map([
      ...cachedProfiles,
      ...(await Promise.all(
        owners.map(async ([uid, owner]) => {
          const profile = profiles.get(owner.email.trim().toLowerCase()) || {};
          const emailName = owner.email.split("@")[0];
          let fullName =
            text(profile.fullname) ||
            [text(profile.firstName), text(profile.lastName)]
              .filter(Boolean)
              .join(" ") ||
            text(profile.displayName) ||
            text(profile.name);
          let avatar =
            secureAvatarUrl(profile.profilePicture) ??
            secureAvatarUrl(profile.profilePictureUrl) ??
            secureAvatarUrl(profile.avatarUrl) ??
            secureAvatarUrl(profile.photoURL);

          // Older profiles may also contain the email-derived placeholder.
          if (!fullName || fullName === emailName) {
            try {
              const authUser = await this.firebaseAdmin.auth().getUser(uid);
              fullName = text(authUser.displayName) || fullName;
              avatar ??= secureAvatarUrl(authUser.photoURL);
            } catch (error) {
              this.logger.warn(
                `Owner auth lookup failed: ${error instanceof Error ? error.message : error}`,
              );
            }
          }

          // Cache display metadata only, never authorization or recipient membership.
          if (fullName && fullName !== emailName) {
            if (this.ownerNames.size >= 5000)
              this.ownerNames.delete(this.ownerNames.keys().next().value!);
            this.ownerNames.set(`${uid}:${owner.email.trim().toLowerCase()}`, {
              name: fullName,
              ...(avatar ? { avatar } : {}),
              expiresAt: Date.now() + 5 * 60_000,
            });
          }
          return [
            uid,
            {
              name: fullName || text(owner.fullName) || emailName || "Cloudence User",
              ...(avatar ? { avatar } : {}),
            },
          ] as const;
        }),
      )),
    ]);

    return files.map((file) => {
      const ownerProfile = ownerProfiles.get(file.ownerId)!;
      return {
        ...file,
        owner: {
          ...file.owner,
          fullName: ownerProfile.name,
          ...(ownerProfile.avatar ? { avatar: ownerProfile.avatar } : {}),
        },
      };
    });
  }

  private sanitizeFileForUser(
    file: CloudenceFileDocument,
    user: AuthenticatedUser,
  ): CloudenceFileDocument {
    const safe = { ...file, url: this.contentUrl(file.id) };
    if (file.ownerId !== user.uid) {
      return { ...safe, users: [] };
    }
    return safe;
  }

  /**
   * Strip all server-only internal fields before sending to the controller.
   * This ensures sha256, ownerId, publicId, isDeleted, deletedAt, deletedBy,
   * resourceType, signedUrl are never serialised over HTTPS to the frontend.
   * Defense-in-depth: normalizeFile() on the Next.js side also strips them,
   * but this prevents leakage entirely at the API boundary.
   */
  toResponse(
    file: CloudenceFileDocument,
    user: AuthenticatedUser,
  ): CloudenceFileResponse {
    return {
      id: file.id,
      name: file.name,
      type: file.type,
      extension: file.extension,
      url: edgeContentUrl(file) ?? this.contentUrl(file.id),
      size: file.size,
      owner: {
        id: file.owner.id,
        fullName: file.owner.fullName,
        ...(file.ownerId === user.uid ? { email: file.owner.email } : {}),
        ...(file.owner.avatar ? { avatar: file.owner.avatar } : {}),
      },
      isOwner: file.ownerId === user.uid,
      ...(file.ownerId === user.uid && (file.protectedLinkRevision || 0) > 0 ? { hasProtectedLinks: true } : {}),
      users: file.users,
      createdAt: file.createdAt,
      updatedAt: file.updatedAt,
      shareExpiresAt: file.shareExpiresAt,
      ...(file.ownerId === user.uid && file.shareExpiresAtByUser
        ? { shareExpiresAtByUser: file.shareExpiresAtByUser }
        : {}),
    };
  }

  /**
   * Combined dashboard endpoint: returns recent files + quota in one Firestore round-trip batch.
   * Avoids the two separate HTTP requests (getFiles + getTotalSpaceUsed) the dashboard page makes.
   */
  async dashboard(user: AuthenticatedUser) {
    const [listResult, quotaResult] = await Promise.all([
      this.list(user, { limit: 10 }),
      this.usage(user),
    ]);
    return {
      recentFiles: listResult.documents,
      quota: quotaResult,
    };
  }

  private async logAudit(
    actor: AuthenticatedUser,
    action:
      | "file.uploaded"
      | "file.renamed"
      | "file.shared"
      | "file.deleted"
      | "file.downloaded",
    fileId: string,
    details: Record<string, unknown>,
  ) {
    const logId = `audit_${randomUUID()}`;
    const auditEntry = {
      id: logId,
      action,
      fileId,
      actor: {
        id: actor.uid,
        email: actor.email,
      },
      details,
      timestamp: new Date().toISOString(),
      createdAt: FieldValue.serverTimestamp(),
    };

    await this.firebaseAdmin
      .db()
      .collection(AUDIT_COLLECTION)
      .doc(logId)
      .set(auditEntry)
      .catch((err) => {
        this.logger.warn(
          `Failed to write audit log for ${action} on ${fileId}: ${err instanceof Error ? err.message : err}`,
        );
      });
  }

  private assertCanEdit(
    file: CloudenceFileDocument | undefined,
    user: AuthenticatedUser,
    action: "rename" | "share" | "delete",
  ): asserts file is CloudenceFileDocument {
    if (!file || file.isDeleted)
      throw new NotFoundException("File was not found.");
    if (file.ownerId !== user.uid) {
      const reason =
        action === "share"
          ? "You cannot share this file because you are not its owner. Only the owner can manage sharing."
          : action === "delete"
            ? "You cannot delete this file because you are not its owner. Only the owner can delete it."
            : action === "rename"
              ? "You cannot rename this file because you are not its owner. Only the owner can rename it."
              : "You are not permitted to modify this file. Only the file owner can perform this action.";
      throw new ForbiddenException(reason);
    }
  }

  private fileType(name: string, contentType: string): CloudenceFileType {
    if (contentType.startsWith("image/")) return "image";
    if (contentType.startsWith("video/")) return "video";
    if (contentType.startsWith("audio/")) return "audio";
    if (
      contentType.includes("pdf") ||
      contentType.includes("document") ||
      contentType.includes("text")
    )
      return "document";
    const extension = this.extension(name);
    if (["jpg", "jpeg", "png", "gif", "webp", "svg"].includes(extension))
      return "image";
    if (["mp4", "mov", "avi", "mkv", "webm"].includes(extension))
      return "video";
    if (["mp3", "wav", "ogg", "m4a", "flac"].includes(extension))
      return "audio";
    return ALLOWED_TYPES.has("other") ? "other" : "document";
  }

  private extension(name: string) {
    return name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  }

}
