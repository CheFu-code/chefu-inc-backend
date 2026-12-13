import {
    Body,
    Controller,
    Delete,
    Get,
    Header,
    Headers,
    NotFoundException,
    Param,
    Patch,
    Post,
    Put,
    Query,
    Redirect,
    Req,
    UseGuards,
} from "@nestjs/common";
import { MarketplaceService } from "./marketplace.service";
import { TrackAppMilestone } from '../tracking/app-milestone.interceptor';
import {
    MarketplaceAuthGuard,
    MarketplaceRequest,
} from "./marketplace-auth.guard";
import { NotificationsService } from "../notifications/notifications.service";

@Controller("shopyethu")
export class MarketplacePublicController {
    constructor(private readonly market: MarketplaceService) {}
    @Get("config") config() {
        return {
            payments: "not-configured",
            collectionEnabled: true,
            deliveryCents: 0,
        };
    }
    @Get("products")
    @Header("Cache-Control", "no-store")
    async products(
        @Query("q") q = "",
        @Query("category") category = "",
        @Query("store") store = "",
        @Query("after") after = "",
        @Query("page") page = "",
        @Query("view") view = "",
        @Query("sort") sort = "newest",
        @Query("includeStoreVerification") includeStoreVerification = "",
    ) {
        const compact = view === "compact";
        if (page === "1" || after)
            return this.market.catalog.page(
                q.slice(0, 120),
                category.slice(0, 60),
                store.slice(0, 150),
                after,
                compact,
                {
                    sort: sort.slice(0, 20),
                    includeStoreVerification: includeStoreVerification === "1",
                },
            );
        return {
            products: await this.market.catalog.browse(
                q.slice(0, 120),
                category.slice(0, 60),
                store.slice(0, 150),
                compact,
            ),
        };
    }
    @Get("products/:id")
    @Header("Cache-Control", "no-store")
    product(@Param("id") id: string) {
        return this.market.catalog.product(id);
    }
    @Get("products/:id/reviews")
    @Header("Cache-Control", "no-store")
    reviews(@Param("id") id: string, @Query("after") after = "") {
        return this.market.reviews.list(id, after);
    }
    @Get("product/:id")
    @Header("Cache-Control", "no-store")
    @Redirect()
    shareProduct(@Param("id") id: string) {
        if (!id || id.length > 150) {
            throw new NotFoundException("Product not found.");
        }
        return {
            url: `shopyethu://product/${encodeURIComponent(id)}`,
            statusCode: 302,
        };
    }
    @Get("stores/:id")
    @Header("Cache-Control", "no-store")
    storefront(
        @Param("id") id: string,
        @Query("page") page = "",
        @Query("view") view = "",
        @Query("sort") sort = "newest",
        @Query("includeStoreVerification") includeStoreVerification = "",
    ) {
        return this.market.catalog.storefront(
            id,
            page === "1",
            view === "compact",
            sort.slice(0, 20),
            includeStoreVerification === "1",
        );
    }
    @Get("store/:id")
    @Header("Cache-Control", "no-store")
    @Redirect()
    shareStore(@Param("id") id: string) {
        if (!id || id.length > 150) {
            throw new NotFoundException("Storefront not found.");
        }
        return {
            url: `shopyethu://store/${encodeURIComponent(id)}`,
            statusCode: 302,
        };
    }
    @Get("order/:id/:qrToken")
    @Header("Cache-Control", "no-store")
    @Redirect()
    async shareOrder(
        @Param("id") id: string,
        @Param("qrToken") qrToken: string,
    ) {
        if (!id || id.length > 150 || !qrToken || qrToken.length > 150) {
            throw new NotFoundException("Order not found.");
        }
        await this.market.orders.assertCurrentQrToken(id, qrToken);
        return {
            url: `shopyethu://order/${encodeURIComponent(id)}?qrToken=${encodeURIComponent(qrToken)}`,
            statusCode: 302,
        };
    }
}

@Controller("shopyethu")
@UseGuards(MarketplaceAuthGuard)
export class MarketplaceCustomerController {
    constructor(
        private readonly market: MarketplaceService,
        private readonly notifications: NotificationsService,
    ) {}
    @Get("me") me(@Req() req: MarketplaceRequest) {
        return this.market.applications.account(req.user);
    }
    @Get("notifications/preferences")
    notificationPreferences(@Req() req: MarketplaceRequest) {
        return this.notifications.getShopYethuPreferences(req.user);
    }
    @Patch("notifications/preferences")
    updateNotificationPreferences(
        @Req() req: MarketplaceRequest,
        @Body() body: unknown,
    ) {
        return this.notifications.updateShopYethuPreferences(req.user, body);
    }
    @Post("application") application(
        @Req() req: MarketplaceRequest,
        @Body() body: Record<string, unknown>,
    ) {
        return this.market.applications.submit(req.user, body);
    }
    @Get("orders") async orders(@Req() req: MarketplaceRequest) {
        return { orders: await this.market.orders.list(req.user) };
    }
    @Get("orders/:id")
    orderDetails(
        @Req() req: MarketplaceRequest,
        @Param("id") id: string,
        @Query("qrToken") qrToken?: string,
    ) {
        return this.market.orders.getForParty(req.user, id, qrToken);
    }
    @Get("orders/:id/reviews")
    reviewedProducts(@Req() req: MarketplaceRequest, @Param("id") id: string) {
        return this.market.reviews.reviewedProducts(req.user, id);
    }
    @Post("products/:id/reviews")
    reviewProduct(
        @Req() req: MarketplaceRequest,
        @Param("id") id: string,
        @Body() body: Record<string, unknown>,
    ) {
        return this.market.reviews.create(req.user, id, body);
    }
    @Post("orders")
    @TrackAppMilestone('shopyethu', 'firstOrderPlaced')
    order(
        @Req() req: MarketplaceRequest,
        @Body() body: Record<string, unknown>,
        @Headers("idempotency-key") key: string,
    ) {
        return this.market.orders.place(req.user, body, key);
    }
    @Post("reports") report(
        @Req() req: MarketplaceRequest,
        @Body() body: Record<string, unknown>,
    ) {
        return this.market.reports.submit(req.user, body);
    }
    @Get("seller/store") mine(
        @Req() req: MarketplaceRequest,
        @Query("page") page = "",
        @Query("after") after = "",
    ) {
        return page === "1" || after
            ? this.market.catalog.minePage(req.user, after)
            : this.market.catalog.mine(req.user);
    }
    @Put("seller/store/status") sellerStoreStatus(
        @Req() req: MarketplaceRequest,
        @Body() body: { paused?: unknown },
    ) {
        return this.market.catalog.setSellerPaused(req.user, body.paused);
    }
    @Get("seller/products/:id") ownProduct(
        @Req() req: MarketplaceRequest,
        @Param("id") id: string,
    ) {
        return this.market.catalog.ownProduct(req.user, id);
    }
    @Put("seller/store") store(
        @Req() req: MarketplaceRequest,
        @Body() body: Record<string, unknown>,
    ) {
        return this.market.catalog.saveStore(req.user, body);
    }
    @Post("seller/products")
    @TrackAppMilestone('shopyethu', 'firstProductCreated')
    createProduct(
        @Req() req: MarketplaceRequest,
        @Body() body: Record<string, unknown>,
        @Headers("idempotency-key") key?: string,
    ) {
        return this.market.catalog.saveProduct(req.user, body, undefined, key);
    }
    @Put("seller/products/:id") updateProduct(
        @Req() req: MarketplaceRequest,
        @Param("id") id: string,
        @Body() body: Record<string, unknown>,
        @Headers("idempotency-key") key?: string,
    ) {
        return this.market.catalog.saveProduct(req.user, body, id, key);
    }
    @Put("seller/products/:id/draft") draftProduct(
        @Req() req: MarketplaceRequest,
        @Param("id") id: string,
    ) {
        return this.market.catalog.draftProduct(req.user, id);
    }
    @Delete("seller/products/:id") deleteProduct(
        @Req() req: MarketplaceRequest,
        @Param("id") id: string,
    ) {
        return this.market.catalog.deleteProduct(req.user, id);
    }
    @Get("seller/orders") async incoming(@Req() req: MarketplaceRequest) {
        return { orders: await this.market.orders.list(req.user, true) };
    }
    @Put("seller/orders/:id") status(
        @Req() req: MarketplaceRequest,
        @Param("id") id: string,
        @Body() body: { status?: unknown },
    ) {
        return this.market.orders.update(req.user, id, body.status);
    }
    @Post("seller/orders/:id/qr")
    regenerateOrderQr(@Req() req: MarketplaceRequest, @Param("id") id: string) {
        return this.market.orders.regenerateQrToken(req.user, id);
    }
    @Put("seller/orders/:id/payment") confirmPayment(
        @Req() req: MarketplaceRequest,
        @Param("id") id: string,
    ) {
        return this.market.orders.confirmPayment(req.user, id);
    }
}
