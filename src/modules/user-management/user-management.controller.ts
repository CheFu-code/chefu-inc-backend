import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import { AuthGuard } from "../auth/auth.guard";
import { AdminRequest, UserManagementGuard } from "./user-management.guard";
import { UserManagementService } from "./user-management.service";
import { UpdateManagedUserDto } from "./user-management.dto";
import { ManagementPerformanceInterceptor } from "./management-performance";

@Controller("admin/user-management")
@UseGuards(AuthGuard, UserManagementGuard)
@UseInterceptors(ManagementPerformanceInterceptor)
export class UserManagementController {
  constructor(private readonly service: UserManagementService) {}

  @Get("session")
  @Header("Cache-Control", "private, no-store")
  session(@Req() request: AdminRequest) {
    return this.service.session(request.user, request.verifiedAdmin);
  }

  @Get("users")
  @Header("Cache-Control", "private, no-store")
  users(
    @Req() request: AdminRequest,
    @Query("limit") limit?: string,
    @Query("cursor") cursor?: string,
    @Query("search") search?: string,
    @Query("view") view?: string,
  ) {
    return this.service.list({ limit, cursor, search, view }, request.user.uid);
  }

  @Get("users/detail")
  @Header("Cache-Control", "private, no-store")
  detail(@Query("email") email?: string) {
    return this.service.detail(email);
  }

  @Get("summary")
  @Header("Cache-Control", "private, no-store")
  summary(@Req() request: AdminRequest, @Query("days") days?: string) {
    return this.service.summary(days, request.user.uid);
  }

  @Get("countries")
  @Header("Cache-Control", "private, max-age=86400")
  countries() {
    return this.service.countries();
  }

  @Patch("users/:uid")
  @Header("Cache-Control", "private, no-store")
  update(
    @Param("uid") uid: string,
    @Body() body: UpdateManagedUserDto,
    @Req() request: AdminRequest,
  ) {
    return this.service.update(uid, body, request.user);
  }

  @Post("users/:uid/verification-email")
  @HttpCode(200)
  @Header("Cache-Control", "private, no-store")
  sendVerificationEmail(
    @Param("uid") uid: string,
    @Req() request: AdminRequest,
  ) {
    return this.service.sendVerificationEmail(uid, request.user);
  }

  @Get("audit")
  @Header("Cache-Control", "private, no-store")
  audit(@Query("cursor") cursor?: string, @Query("target") target?: string) {
    return this.service.audit(cursor, target);
  }
}
