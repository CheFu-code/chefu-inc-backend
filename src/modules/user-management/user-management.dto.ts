import { IsBoolean, IsIn, IsString, Length, ValidateIf } from "class-validator";

export class UpdateManagedUserDto {
  @ValidateIf((_object, value) => value !== undefined)
  @IsBoolean()
  disabled?: boolean;

  @ValidateIf((_object, value) => value !== undefined)
  @IsIn([true])
  revokeSessions?: true;

  @ValidateIf((_object, value) => value !== undefined)
  @IsIn(["user", "admin", "moderator", "support"])
  role?: "user" | "admin" | "moderator" | "support";

  @ValidateIf((_object, value) => value !== undefined)
  @IsString()
  @Length(2, 2)
  countryCode?: string;

  @ValidateIf((_object, value) => value !== undefined)
  @IsString()
  @Length(1, 64)
  appId?: string;

  @ValidateIf((_object, value) => value !== undefined)
  @IsBoolean()
  appEnabled?: boolean;
}
