import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsPositive,
  IsString,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from "class-validator";

const phonePattern = /^\+?[0-9]{7,16}$/;
const moneyLimits = { min: 0, max: 999999 };

export class LoginDto {
  @IsEmail() @MaxLength(255) email!: string;
  @IsString() @Length(8, 72) password!: string;
}

export class RegisterDto {
  @IsEmail() @MaxLength(255) email!: string;
  @IsString() @Length(8, 72) password!: string;
  @IsString() @Length(1, 100) first_name!: string;
  @IsString() @Length(1, 100) last_name!: string;
  @IsOptional() @IsString() @Matches(phonePattern) phone?: string;
  @IsOptional() @IsString() @Length(1, 100) store?: string;
}

export class GoogleCredentialDto {
  @IsString() @Length(1, 8192) credential!: string;
}

export class UpdateProfileDto {
  @IsOptional() @IsString() @Length(1, 100) first_name?: string;
  @IsOptional() @IsString() @Length(1, 100) last_name?: string;
  @IsOptional() @IsString() @Matches(phonePattern) phone?: string;
}

export class ChangeUserDto {
  @IsOptional() @IsBoolean() is_active?: boolean;
  @IsOptional() @IsIn(["admin", "buyer", "vendor"]) role?: string;
}

export class VendorsQueryDto {
  @IsOptional()
  @IsIn(["pending", "approved", "suspended", "rejected"])
  status?: string;
}

export class VendorDecisionDto {
  @IsIn(["approved", "suspended", "rejected"]) status!: string;
  @IsOptional() @IsNumber() @Min(0) @Max(100) commission_rate?: number;
}

export class SettingsDto {
  @IsNumber() @Min(moneyLimits.min) @Max(moneyLimits.max) shipping!: number;
}

export class PayoutRequestDto {
  @IsNumber() @IsPositive() @Max(moneyLimits.max) amount!: number;
}

export class PayoutDecisionDto {
  @IsIn(["approved", "rejected"]) status!: string;
}

export class CreateCategoryDto {
  @IsString() @Length(1, 100) name!: string;
  @IsString()
  @Length(1, 100)
  @Matches(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  slug!: string;
  @IsOptional() @IsString() @Length(36, 36) parent_id?: string;
}

export class RenameCategoryDto {
  @IsString() @Length(1, 100) name!: string;
}

export class BrowseProductsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100000)
  page?: number;
  @IsOptional() @IsString() @MaxLength(100) category?: string;
  @IsOptional() @IsString() @MaxLength(120) q?: string;
  @IsOptional() @IsIn(["price", "recent", "highest"]) sort?: string;
  @IsOptional() @IsString() ids?: string;
}

export class ProductListingDto {
  @IsString() @Length(1, 180) name!: string;
  @IsString() @Length(1, 4000) description!: string;
  @IsString() @Length(1, 50) sku!: string;
  @IsNumber() @IsPositive() @Max(moneyLimits.max) price!: number;
  @IsInt() @Min(0) @Max(1000000) stock_quantity!: number;
  @IsString() @Length(36, 36) category_id!: string;
  @IsOptional() @IsObject() attributes?: Record<string, string>;
  @IsOptional()
  @IsString()
  @MaxLength(500)
  @Matches(/^(https:\/\/[^\s]+|\/storage\/[\w./-]+)$/)
  image_url?: string;
}

export class UpdateCatalogDto {
  @IsOptional() @IsString() @Length(1, 180) name?: string;
  @IsOptional() @IsString() @Length(1, 4000) description?: string;
  @IsOptional() @IsString() @Length(1, 50) sku?: string;
  @IsOptional() @IsNumber() @IsPositive() @Max(moneyLimits.max) price?: number;
  @IsOptional() @IsInt() @Min(0) @Max(1000000) stock_quantity?: number;
  @IsOptional() @IsString() @Length(36, 36) category_id?: string;
  @IsOptional() @IsObject() attributes?: Record<string, string>;
  @IsOptional()
  @IsString()
  @MaxLength(500)
  @Matches(/^(https:\/\/[^\s]+|\/storage\/[\w./-]+)$/)
  image_url?: string;
  @IsOptional() @IsIn(["active", "inactive"]) status?: string;
}

export class ReviewDto {
  @IsString() @Length(36, 36) product_id!: string;
  @IsInt() @Min(1) @Max(5) rating!: number;
  @IsString() @Length(1, 2000) comment!: string;
}

export class CartLineDto {
  @IsString() @Length(36, 36) product_id!: string;
  @IsInt() @Min(1) @Max(99) quantity!: number;
}

export class AddressDto {
  @IsString() @Length(1, 250) street!: string;
  @IsString() @Length(1, 100) city!: string;
  @IsString() @Length(1, 100) country!: string;
  @IsString() @Length(1, 20) postal_code!: string;
  @IsString() @Matches(phonePattern) phone!: string;
}

export class OrderLineDto {
  @IsString() @Length(36, 36) product_id!: string;
  @IsInt() @Min(1) @Max(99) quantity!: number;
}

export class PlaceOrderDto {
  @IsString() @Length(36, 36) request_key!: string;
  @IsOptional() @IsIn(["cod", "test_approve", "test_decline"]) payment_method?: string;
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => OrderLineDto)
  items!: OrderLineDto[];
  @IsOptional()
  @IsInt()
  @Min(0)
  expected_cents?: number;
  @IsObject()
  @ValidateNested()
  @Type(() => AddressDto)
  address!: AddressDto;
}

export class OrderStatusDto {
  @IsIn(["cancelled", "confirmed", "shipped", "delivered"]) status!: string;
}

export class OrdersQueryDto {
  @IsOptional() @IsString() @MaxLength(20) status?: string;
}
