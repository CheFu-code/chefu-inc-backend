import { Inject, Injectable, Logger } from '@nestjs/common';
import { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';
import { GooglePlayListingReader, PLAY_PACKAGES, validListing, type PlayListing } from './google-play-listing.reader';

export const PLAY_LISTING_READER = 'PLAY_LISTING_READER';
const DAY = 24 * 60 * 60 * 1000;
const RETRY_DELAY = 5 * 60 * 1000;

@Injectable()
export class CompanyProductsService {
  private readonly logger = new Logger(CompanyProductsService.name);
  private readonly memory = new Map<string, { listing?: PlayListing; nextRefresh: number }>();
  private readonly pending = new Map<string, Promise<PlayListing | undefined>>();

  constructor(
    private readonly firebase: FirebaseAdminService,
    @Inject(PLAY_LISTING_READER) private readonly reader: GooglePlayListingReader | null,
  ) {}

  async getListings() {
    if (!this.reader) return { listings: [] };
    const results = await Promise.all(PLAY_PACKAGES.map(packageName => this.getListing(packageName)));
    return { listings: results.filter((item): item is PlayListing => !!item) };
  }

  private getListing(packageName: string): Promise<PlayListing | undefined> {
    const cached = this.memory.get(packageName);
    if (cached && cached.nextRefresh > Date.now()) return Promise.resolve(cached.listing);
    const pending = this.pending.get(packageName);
    if (pending) return pending;
    const request = this.refresh(packageName).finally(() => { this.pending.delete(packageName); });
    this.pending.set(packageName, request);
    return request;
  }

  private async refresh(packageName: string): Promise<PlayListing | undefined> {
    let previous = this.memory.get(packageName)?.listing;
    if (!previous) {
      try {
        const snapshot = await this.firebase.db().collection('companyPlayListings').doc(packageName).get();
        const saved: unknown = snapshot.data();
        if (validListing(saved, packageName)) {
          previous = { packageName, title: saved.title, shortDescription: saved.shortDescription,
            language: saved.language, updatedAt: saved.updatedAt };
        }
      } catch {
        this.logger.warn(`Google Play listing cache read failed for ${packageName}.`);
      }
      if (previous && Date.parse(previous.updatedAt) + DAY > Date.now()) {
        this.memory.set(packageName, { listing: previous, nextRefresh: Date.parse(previous.updatedAt) + DAY });
        return previous;
      }
    }

    try {
      const listing = await this.reader!.read(packageName);
      this.memory.set(packageName, { listing, nextRefresh: Date.parse(listing.updatedAt) + DAY });
      try {
        await this.firebase.db().collection('companyPlayListings').doc(packageName).set(listing);
      } catch {
        this.logger.warn(`Google Play listing cache write failed for ${packageName}.`);
      }
      return listing;
    } catch {
      // Never expose credential-bearing Google errors to logs or public responses.
      this.logger.warn(`Google Play listing refresh failed for ${packageName}; using fallback.`);
      this.memory.set(packageName, { listing: previous, nextRefresh: Date.now() + RETRY_DELAY });
      return previous;
    }
  }
}
