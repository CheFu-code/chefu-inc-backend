import { Filter, type Firestore } from "firebase-admin/firestore";
import { COLLECTION } from "./cloudence.constants";
import type { CloudenceFileDocument } from "./cloudence.types";

const MAX_MATCHES_TO_CHECK = 100;
type DuplicateIdentity = Pick<CloudenceFileDocument, 'id' | 'name' | 'ownerId' | 'originalSha256' | 'originalSize' |
  'sha256' | 'size' | 'isDeleted' | 'isPurging' | 'versionParentId' | 'storageDeletionStatus'>;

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
    .where(Filter.or(Filter.where('originalSha256', '==', hash), Filter.where('sha256', '==', hash)))
    .select('name', 'ownerId', 'originalSha256', 'originalSize', 'sha256', 'size', 'isDeleted', 'isPurging', 'versionParentId', 'storageDeletionStatus')
    .limit(MAX_MATCHES_TO_CHECK).get();
  const available = (file: DuplicateIdentity) => file.ownerId === ownerId && !file.isDeleted && !file.isPurging && !file.versionParentId && file.storageDeletionStatus !== 'complete';
  // One bounded query covers both current originals and unchanged legacy files.
  // The second check keeps ownership, availability and size mandatory on either branch.
  return snapshot.docs.map(doc => ({ ...doc.data(), id: doc.id }) as DuplicateIdentity)
    .find(file => available(file) && ((file.originalSha256 === hash && file.originalSize === size) || (file.sha256 === hash && file.size === size)));
}
