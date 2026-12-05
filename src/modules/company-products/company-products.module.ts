import { Logger, Module } from '@nestjs/common';
import { FirebaseAdminModule } from '../firebase-admin/firebase-admin.module';
import { readGooglePlayFederationConfig } from '../cloudence/google-play-auth.config';
import { createGooglePlayFederatedClient } from '../cloudence/google-play-federation';
import { CompanyProductsController } from './company-products.controller';
import { CompanyProductsService, PLAY_LISTING_READER } from './company-products.service';
import { GooglePlayListingReader } from './google-play-listing.reader';

@Module({
  imports: [FirebaseAdminModule],
  controllers: [CompanyProductsController],
  providers: [CompanyProductsService, {
    provide: PLAY_LISTING_READER,
    useFactory: () => {
      const logger = new Logger('GooglePlayListings');
      const config = readGooglePlayFederationConfig({
        ...process.env,
        GOOGLE_PLAY_SERVICE_ACCOUNT_EMAIL: process.env.GOOGLE_PLAY_LISTINGS_SERVICE_ACCOUNT_EMAIL
          || process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_EMAIL,
      });
      if (!config) {
        logger.warn('Google Play workload identity is not configured; local website copy will be used.');
        return null;
      }
      const client = createGooglePlayFederatedClient(config);
      return new GooglePlayListingReader(async (url, method) => {
        const response = await client.request<unknown>({
          url, method, ...(method === 'POST' ? { data: {} } : {}),
          timeout: 5000, retry: false,
        });
        return response.data;
      }, 'en-ZA',
      () => logger.warn('Google Play listing snapshot cleanup failed; the uncommitted edit will expire.'));
    },
  }],
})
export class CompanyProductsModule {}
