import type { Firestore } from "firebase-admin/firestore";
import { COLLECTION } from "./cloudence.constants";
import type { CloudenceFileDocument } from "./cloudence.types";

const MAX_MATCHES_TO_CHECK = 100;

/** Finds existing, non-deleted files owned by the same user with identical content. */
export async function findOwnedDuplicatesByHash(
  db: Firestore,
  ownerId: string,
  sha256: string,
): Promise<CloudenceFileDocument[]> {
  const snapshot = await db
    .collection(COLLECTION)
    .where("ownerId", "==", ownerId)
    .where("sha256", "==", sha256)
    .limit(MAX_MATCHES_TO_CHECK)
    .get();

  return snapshot.docs
    .map(
      (document) =>
        ({ ...document.data(), id: document.id }) as CloudenceFileDocument,
    )
    .filter((file) => !file.isDeleted && !file.isPurging && !file.versionParentId && file.storageDeletionStatus !== 'complete' && file.ownerId === ownerId);
}

/** Advisory only: never creates a file or grants access based on a client-supplied hash. */
export async function findOriginalDuplicate(db: Firestore, ownerId: string, hash: string, size: number) {
  const snapshot = await db.collection(COLLECTION).where('ownerId', '==', ownerId)
    .where('originalSha256', '==', hash).limit(MAX_MATCHES_TO_CHECK).get();
  const available = (file: CloudenceFileDocument) => file.ownerId === ownerId && !file.isDeleted && !file.isPurging && !file.versionParentId && file.storageDeletionStatus !== 'complete';
  const original = snapshot.docs.map(doc => ({ ...doc.data(), id: doc.id }) as CloudenceFileDocument)
    .find(file => available(file) && file.originalSha256 === hash && file.originalSize === size);
  if (original) return original;
  // Older, unmodified files can also match their stored-content fingerprint.
  return (await findOwnedDuplicatesByHash(db, ownerId, hash)).find(file => file.size === size);
}
