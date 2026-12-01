import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { AuthenticatedUser } from '../auth/authenticated-user';
import { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';
import { COLLECTION } from './cloudence.constants';
import { CloudenceFoldersService } from './cloudence-folders.service';
import { CloudenceFileDocument } from './cloudence.types';

@Injectable()
export class CloudenceSharedAccessService {
  constructor(
    private readonly firebase: FirebaseAdminService,
    private readonly folders: CloudenceFoldersService,
  ) {}

  async leave(user: AuthenticatedUser, id: string) {
    const email = user.email?.trim().toLowerCase();
    if (!email) throw new ForbiddenException('An email address is required to remove shared access.');
    const ref = this.firebase.db().collection(COLLECTION).doc(id);
    await this.firebase.db().runTransaction(async (transaction) => {
      const file = (await transaction.get(ref)).data() as CloudenceFileDocument | undefined;
      if (!file || file.isDeleted) throw new NotFoundException('File was not found.');
      if (file.ownerId === user.uid) {
        throw new ForbiddenException('Owners must use Delete file to remove their own files.');
      }
      // Only the authenticated recipient can leave; no caller-supplied recipient is accepted.
      const users = file.users.filter((recipient) => recipient.trim().toLowerCase() !== email);
      if (users.length === file.users.length) {
        throw new ForbiddenException('This file is not shared with you.');
      }
      const shareExpiresAtByUser = Object.fromEntries(
        Object.entries(file.shareExpiresAtByUser ?? {}).filter(([recipient]) => recipient.trim().toLowerCase() !== email),
      );
      // Read personal folder state before writing the file, as Firestore requires.
      await this.folders.removePlacement(transaction, user, id);
      transaction.update(ref, { users, shareExpiresAtByUser, updatedAt: new Date().toISOString() });
    });
    return { status: 'success' };
  }
}
