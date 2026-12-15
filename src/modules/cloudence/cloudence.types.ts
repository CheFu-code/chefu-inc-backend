export type CloudenceFileType = 'document' | 'image' | 'video' | 'audio' | 'other';

export type CloudenceFileDocument = {
  id: string;
  name: string;
  type: CloudenceFileType;
  extension: string;
  /** Private provider URL, retained internally and never returned to clients. */
  url: string;
  storageProvider?: 'cloudinary' | 'r2';
  storageKey?: string;
  storageDeletionStatus?: 'pending' | 'complete';
  storageDeletedAt?: string;
  /** Legacy public URL, retained only for migration and never returned to clients. */
  signedUrl?: string;
  size: number;
  ownerId: string;
  owner: {
    id: string;
    fullName: string;
    email: string;
    avatar?: string;
  };
  users: string[];
  publicId: string;
  resourceType: string;
  deliveryType?: 'upload' | 'authenticated';
  createdAt: string;
  updatedAt: string;
  isDeleted?: boolean;
  deletedAt?: string;
  deletedBy?: string;
  retained?: boolean;
  retentionKind?: 'file' | 'version';
  purgeAfter?: string;
  cleanupAfter?: string;
  cleanupShard?: number;
  purgeLeaseToken?: string;
  purgeLeaseUntil?: number;
  purgeAttempts?: number;
  metadataExpiresAt?: FirebaseFirestore.Timestamp;
  isPurging?: boolean;
  versionParentId?: string;
  versions?: string[];
  protectedLinkRevision?: number;
  sha256?: string;
  /** Server-calculated identity of bytes before image metadata removal/sanitization. */
  originalSha256?: string;
  originalSize?: number;
  shareExpiresAt?: string;
  shareExpiresAtByUser?: Record<string, string | null>;
};

/** Kept for backward-compat; dataBase64 is no longer used — upload now accepts multipart via multer. */
export type UploadCloudenceFileInput = {
  name?: string;
  contentType?: string;
};

export type UpdateCloudenceFileInput = {
  name?: string;
  users?: string[];
  addUsers?: string[];
  removeUsers?: string[];
  shareExpiresAt?: string;
  userExpiration?: { email: string; expiresAt: string | null };
};

/**
 * Lean response DTO — only public-safe fields sent over HTTPS to the frontend.
 * Strips sha256, ownerId, publicId, isDeleted, deletedAt, deletedBy, resourceType, signedUrl.
 * Defense-in-depth: normalizeFile() on the Next.js side also strips, but this prevents
 * leakage at the API boundary regardless of what the frontend does.
 */
export type CloudenceFileResponse = {
  hasProtectedLinks?: boolean;
  /** Set only by upload responses when an identical owned copy already exists. */
  duplicate?: boolean;
  /** Personal folder placement for the requesting user, when section context is supplied. */
  folderId?: string | null;
  isOwner: boolean;
  id: string;
  name: string;
  type: CloudenceFileType;
  extension: string;
  /** Authenticated API content endpoint; storage URLs never leave the backend. */
  url: string;
  size: number;
  owner: { id: string; fullName: string; email?: string; avatar?: string };
  users: string[];
  createdAt: string;
  updatedAt: string;
  shareExpiresAt?: string;
  shareExpiresAtByUser?: Record<string, string | null>;
};
