import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEmail,
  IsEnum,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
} from 'class-validator';
import {
  ListingStatus,
  PaymentMethod,
  PickupMethod,
  ProductCondition,
  RentalUnit,
  ReportPriority,
  ReportTargetType,
} from '@prisma/client';

export class UpdatePayoutDetailsDto {
  @ApiProperty({ enum: ['UPI', 'BANK'] })
  @IsIn(['UPI', 'BANK'])
  method!: 'UPI' | 'BANK';

  @ApiPropertyOptional({ example: 'owner@okaxis' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  upiId?: string;

  @ApiPropertyOptional({ example: 'Raghaw Sharma' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  accountName?: string;

  @ApiPropertyOptional({ example: '123456789012' })
  @IsOptional()
  @IsString()
  @MaxLength(30)
  accountNumber?: string;

  @ApiPropertyOptional({ example: 'HDFC0001234' })
  @IsOptional()
  @IsString()
  @MaxLength(15)
  ifsc?: string;
}

export class RegisterFcmTokenDto {
  @ApiProperty({ description: 'Firebase Cloud Messaging device registration token' })
  @IsString()
  @MinLength(10)
  token!: string;
}

export class UpdateProfileDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  name?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsEmail()
  email?: string;

  @ApiPropertyOptional({ example: '+91 98765 43210' })
  @IsOptional()
  @IsString()
  @Matches(/^[+\d\s-]{10,16}$/, { message: 'Enter a valid mobile number' })
  phone?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(120)
  location?: string;

  @ApiPropertyOptional({ nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(500)
  avatarUrl?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isOwnerEnabled?: boolean;
}

export class CreateAddressDto {
  @ApiProperty({ example: 'Home' })
  @IsString()
  @IsNotEmpty()
  label!: string;

  @ApiProperty({ example: 'Tower B, Flat 904, Sector 62' })
  @IsString()
  @IsNotEmpty()
  line1!: string;

  @ApiProperty({ example: 'Noida' })
  @IsString()
  @IsNotEmpty()
  city!: string;

  @ApiProperty({ example: '201309' })
  @IsString()
  @MinLength(6)
  @MaxLength(10)
  pincode!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(-90)
  @Max(90)
  lat?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(-180)
  @Max(180)
  lng?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isDefault?: boolean;
}

export class CreateListingDto {
  @ApiProperty({ example: 'Canon EOS R50 Mirrorless Camera' })
  @IsString()
  @MinLength(3)
  @MaxLength(120)
  name!: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  categoryId!: string;

  @ApiProperty()
  @IsString()
  @MinLength(10)
  @MaxLength(2000)
  description!: string;

  @ApiProperty({ type: [String] })
  @IsArray()
  @ArrayMinSize(1)
  @IsString({ each: true })
  images!: string[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(1)
  hourlyPrice?: number;

  @ApiProperty({ example: 800 })
  @IsInt()
  @Min(50)
  dailyPrice!: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(1)
  weeklyPrice?: number;

  @ApiProperty({ example: 3000 })
  @IsInt()
  @Min(0)
  securityDeposit!: number;

  @ApiProperty({ example: 'Noida Sector 62' })
  @IsString()
  @IsNotEmpty()
  location!: string;

  @ApiPropertyOptional({ example: 'Noida' })
  @IsOptional()
  @IsString()
  city?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(-90)
  @Max(90)
  lat?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(-180)
  @Max(180)
  lng?: number;

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @IsInt()
  @Min(1)
  minRentalDays?: number;

  @ApiPropertyOptional({ enum: PickupMethod })
  @IsOptional()
  @IsEnum(PickupMethod)
  pickupMethod?: PickupMethod;

  @ApiPropertyOptional({ enum: ProductCondition })
  @IsOptional()
  @IsEnum(ProductCondition)
  condition?: ProductCondition;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(800)
  instructions?: string;

  @ApiProperty({ example: '2026-12-22' })
  @IsDateString()
  availabilityStart!: string;

  @ApiProperty({ example: '2027-06-30' })
  @IsDateString()
  availabilityEnd!: string;

  @ApiProperty({ example: true })
  @IsBoolean()
  ownershipDeclared!: boolean;
}

export class UpdateListingDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(120)
  name?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  categoryId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MinLength(10)
  @MaxLength(2000)
  description?: string;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @IsString({ each: true })
  images?: string[];

  @ApiPropertyOptional({ nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsInt()
  @Min(1)
  hourlyPrice?: number | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(50)
  dailyPrice?: number;

  @ApiPropertyOptional({ nullable: true })
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsInt()
  @Min(1)
  weeklyPrice?: number | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  minRentalDays?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  securityDeposit?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  location?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  city?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(-90)
  @Max(90)
  lat?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(-180)
  @Max(180)
  lng?: number;

  @ApiPropertyOptional({ enum: PickupMethod })
  @IsOptional()
  @IsEnum(PickupMethod)
  pickupMethod?: PickupMethod;

  @ApiPropertyOptional({ enum: ProductCondition })
  @IsOptional()
  @IsEnum(ProductCondition)
  condition?: ProductCondition;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  instructions?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsDateString()
  availabilityStart?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsDateString()
  availabilityEnd?: string;
}

export class ToggleListingStatusDto {
  @ApiProperty({ enum: [ListingStatus.PAUSED, ListingStatus.APPROVED] })
  @IsEnum(ListingStatus)
  status!: ListingStatus;
}

export class BookingQuoteDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  productId!: string;

  @ApiProperty({ example: '2026-12-26' })
  @IsDateString()
  startDate!: string;

  @ApiProperty({ example: '2026-12-28' })
  @IsDateString()
  endDate!: string;

  @ApiPropertyOptional({ enum: ['DATE', 'HOURLY'], default: 'DATE' })
  @IsOptional()
  @IsIn(['DATE', 'HOURLY'])
  mode?: 'DATE' | 'HOURLY';

  @ApiPropertyOptional({ example: 4 })
  @IsOptional()
  @IsInt()
  @Min(2)
  @Max(12)
  hours?: number;
}

export class CreateBookingDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  productId!: string;

  @ApiProperty({ example: '2026-12-26' })
  @IsDateString()
  startDate!: string;

  @ApiProperty({ example: '2026-12-28' })
  @IsDateString()
  endDate!: string;

  @ApiPropertyOptional({ enum: ['DATE', 'HOURLY'] })
  @IsOptional()
  @IsIn(['DATE', 'HOURLY'])
  mode?: 'DATE' | 'HOURLY';

  @ApiPropertyOptional({ example: 4 })
  @IsOptional()
  @IsInt()
  @Min(2)
  @Max(12)
  hours?: number;

  @ApiPropertyOptional({ enum: RentalUnit, default: RentalUnit.DAILY })
  @IsOptional()
  @IsEnum(RentalUnit)
  rentalUnit?: RentalUnit;

  @ApiPropertyOptional({ example: 3 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  quantity?: number;

  @ApiPropertyOptional({ enum: PickupMethod })
  @IsOptional()
  @IsEnum(PickupMethod)
  pickupMethod?: PickupMethod;
}

export class OwnerRespondBookingDto {
  @ApiProperty({ enum: ['accept', 'reject'] })
  @IsIn(['accept', 'reject'])
  decision!: 'accept' | 'reject';
}

export class PayBookingDto {
  @ApiProperty({ enum: PaymentMethod })
  @IsEnum(PaymentMethod)
  method!: PaymentMethod;

  @ApiPropertyOptional({ description: 'Razorpay Order ID returned by /razorpay-order' })
  @IsOptional()
  @IsString()
  razorpayOrderId?: string;

  @ApiPropertyOptional({ description: 'Razorpay Payment ID returned by Checkout SDK' })
  @IsOptional()
  @IsString()
  razorpayPaymentId?: string;

  @ApiPropertyOptional({ description: 'Razorpay HMAC-SHA256 signature returned by Checkout SDK' })
  @IsOptional()
  @IsString()
  razorpaySignature?: string;
}

export class VerifyOtpActionDto {
  @ApiProperty({ example: '4829' })
  @IsString()
  @MinLength(4)
  @MaxLength(6)
  otp!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  photoUrl?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

export class CancelBookingDto {
  @ApiProperty({ example: 'Schedule changed' })
  @IsString()
  @MinLength(3)
  @MaxLength(400)
  reason!: string;
}

export class CreateConversationDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  productId!: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  ownerId!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  bookingId?: string;
}

export class SendMessageDto {
  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(2000)
  text!: string;
}

export class CreateReviewDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  bookingId!: string;

  @ApiProperty({ minimum: 1, maximum: 5 })
  @IsInt()
  @Min(1)
  @Max(5)
  rating!: number;

  @ApiProperty()
  @IsString()
  @MinLength(3)
  @MaxLength(1000)
  comment!: string;
}

export class CreateReportDto {
  @ApiProperty({ enum: ReportTargetType })
  @IsEnum(ReportTargetType)
  targetType!: ReportTargetType;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  targetId!: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  targetLabel!: string;

  @ApiProperty()
  @IsString()
  @MinLength(3)
  @MaxLength(200)
  reason!: string;

  @ApiProperty()
  @IsString()
  @MinLength(3)
  @MaxLength(2000)
  description!: string;

  @ApiPropertyOptional({ enum: ReportPriority })
  @IsOptional()
  @IsEnum(ReportPriority)
  priority?: ReportPriority;
}

export class PresignUploadDto {
  @ApiProperty({ example: 'camera-front.jpg' })
  @IsString()
  @IsNotEmpty()
  fileName!: string;

  @ApiProperty({ example: 'image/jpeg' })
  @IsIn(['image/jpeg', 'image/png', 'image/webp'])
  contentType!: string;

  @ApiPropertyOptional({ enum: ['products', 'handovers', 'returns', 'avatars'], default: 'products' })
  @IsOptional()
  @IsIn(['products', 'handovers', 'returns', 'avatars'])
  folder?: 'products' | 'handovers' | 'returns' | 'avatars';
}
