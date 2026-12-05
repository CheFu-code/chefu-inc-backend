import { Controller, Get, Header } from '@nestjs/common';
import { CompanyProductsService } from './company-products.service';

@Controller('company-products')
export class CompanyProductsController {
  constructor(private readonly products: CompanyProductsService) {}

  @Get('google-play')
  @Header('Cache-Control', 'public, max-age=300, s-maxage=300')
  getGooglePlayListings() {
    return this.products.getListings();
  }
}
