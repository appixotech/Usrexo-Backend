import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import {
  BookingStatus,
  DepositStatus,
  ListingStatus,
  NotificationType,
  PaymentStatus,
  PayoutStatus,
  PickupMethod,
  ProductCondition,
  RentalUnit,
  ReportTargetType,
  UserRole,
  UserStatus,
} from '@prisma/client';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { normalizePhone } from '../auth/auth.module';
import { AppAuthGuard, AuthPayload, CurrentUser } from '../common/guards';
import { PushNotificationService } from '../notifications/push.service';
import { ChatGateway } from '../chat/chat.gateway';
import { calculateBookingPrice } from './booking-pricing';
import { haversineKm, LocationService } from './location.service';
import {
  BookingQuoteDto,
  CancelBookingDto,
  CreateAddressDto,
  CreateBookingDto,
  CreateConversationDto,
  CreateListingDto,
  CreateReportDto,
  CreateReviewDto,
  OwnerRespondBookingDto,
  PayBookingDto,
  PresignUploadDto,
  RegisterFcmTokenDto,
  SendMessageDto,
  ToggleListingStatusDto,
  UpdateListingDto,
  UpdatePayoutDetailsDto,
  UpdateProfileDto,
  VerifyOtpActionDto,
} from './dto';

function otp4() {
  return String(Math.floor(1000 + Math.random() * 9000));
}

const ACTIVE_BOOKING_STATUSES: BookingStatus[] = [
  BookingStatus.ACCEPTED,
  BookingStatus.PAYMENT_PENDING,
  BookingStatus.CONFIRMED,
  BookingStatus.ACTIVE,
  BookingStatus.RETURN_PENDING,
];

@ApiTags('App API')
@Controller('api/v1')
export class AppApiController {
  private homeCache: { data: unknown; expiresAt: number } | null = null;

  private invalidateHomeCache() {
    this.homeCache = null;
  }

  constructor(
    private prisma: PrismaService,
    private push: PushNotificationService,
    private chatGateway: ChatGateway,
    private location: LocationService,
  ) {}

  // ---- HEALTH & READINESS ----

  @ApiOperation({ summary: 'Service & database health probe' })
  @Get('health')
  async getHealth() {
    let db = 'disconnected';
    try {
      await this.prisma.$queryRaw`SELECT 1`;
      db = 'connected';
    } catch {
      db = 'disconnected';
    }
    return { status: 'ok', service: 'usrexo-backend', database: db, timestamp: new Date().toISOString() };
  }

  // ---- GOOGLE MAPS LOCATION PROXY (KEY STAYS SERVER-SIDE) ----

  @ApiOperation({ summary: 'Search Indian locations via Google Places Autocomplete' })
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  @Get('location/autocomplete')
  locationAutocomplete(@Query('q') q = '', @Query('sessionToken') sessionToken?: string) {
    return this.location.autocomplete(q, sessionToken);
  }

  @ApiOperation({ summary: 'Resolve Google Place ID to area, city, state, pincode, lat/lng' })
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @Get('location/place')
  locationPlace(@Query('placeId') placeId = '', @Query('sessionToken') sessionToken?: string) {
    return this.location.placeDetails(placeId, sessionToken);
  }

  @ApiOperation({ summary: 'Reverse geocode device GPS coordinates to Indian address' })
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @Get('location/reverse')
  locationReverse(@Query('lat') lat = '', @Query('lng') lng = '') {
    return this.location.reverseGeocode(Number(lat), Number(lng));
  }

  // ---- PUBLIC DISCOVERY ----

  @Get('home')
  async getHome() {
    if (this.homeCache && this.homeCache.expiresAt > Date.now()) {
      return this.homeCache.data;
    }

    const [categories, banners, featuredProducts, recentProducts, settings] = await Promise.all([
      this.prisma.category.findMany({ orderBy: { createdAt: 'asc' } }),
      this.prisma.banner.findMany({ where: { active: true }, orderBy: { createdAt: 'desc' } }),
      this.prisma.product.findMany({
        where: { status: ListingStatus.APPROVED, featured: true },
        select: {
          id: true,
          ownerId: true,
          name: true,
          dailyPrice: true,
          hourlyPrice: true,
          weeklyPrice: true,
          securityDeposit: true,
          location: true,
          city: true,
          rating: true,
          reviewCount: true,
          images: { select: { url: true }, orderBy: { sortOrder: 'asc' }, take: 1 },
          category: { select: { id: true, name: true, slug: true } },
        },
        take: 10,
      }),
      this.prisma.product.findMany({
        where: { status: ListingStatus.APPROVED },
        select: {
          id: true,
          ownerId: true,
          name: true,
          dailyPrice: true,
          weeklyPrice: true,
          securityDeposit: true,
          location: true,
          city: true,
          rating: true,
          reviewCount: true,
          images: { select: { url: true }, orderBy: { sortOrder: 'asc' }, take: 1 },
          category: { select: { id: true, name: true, slug: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: 8,
      }),
      this.prisma.platformSetting.findUnique({ where: { id: 1 } }),
    ]);

    const payload = {
      categories,
      banners,
      featuredProducts,
      popularProducts: featuredProducts,
      recentProducts,
      settings,
    };
    this.homeCache = { data: payload, expiresAt: Date.now() + 30 * 1000 };
    return payload;
  }

  @Get('products')
  async searchProducts(
    @Query('q') q?: string,
    @Query('categoryId') categoryId?: string,
    @Query('city') city?: string,
    @Query('maxPrice') maxPrice?: string,
    @Query('lat') latRaw?: string,
    @Query('lng') lngRaw?: string,
    @Query('radiusKm') radiusKmRaw?: string,
    @Query('startDate') startDateRaw?: string,
    @Query('endDate') endDateRaw?: string,
    @Query('sort') sort?: 'popular' | 'nearest' | 'price_low' | 'price_high',
  ) {
    const userLat = latRaw !== undefined && latRaw !== '' ? Number(latRaw) : NaN;
    const userLng = lngRaw !== undefined && lngRaw !== '' ? Number(lngRaw) : NaN;
    const hasCoords =
      Number.isFinite(userLat) &&
      Number.isFinite(userLng) &&
      userLat >= -90 &&
      userLat <= 90 &&
      userLng >= -180 &&
      userLng <= 180;
    const radiusKm = radiusKmRaw !== undefined && radiusKmRaw !== '' ? Number(radiusKmRaw) : NaN;
    const hasRadius = hasCoords && Number.isFinite(radiusKm) && radiusKm > 0;

    const where: any = { status: ListingStatus.APPROVED };
    if (categoryId && categoryId !== 'all') where.categoryId = categoryId;
    // Only filter by exact city string when we do NOT have GPS/place coordinates
    if (!hasCoords && city && city !== 'All') {
      where.city = { contains: city, mode: 'insensitive' };
    }
    if (maxPrice) where.dailyPrice = { lte: Number(maxPrice) };
    if (q?.trim()) {
      const term = q.trim();
      where.OR = [
        { name: { contains: term, mode: 'insensitive' } },
        { description: { contains: term, mode: 'insensitive' } },
        { location: { contains: term, mode: 'insensitive' } },
        { city: { contains: term, mode: 'insensitive' } },
      ];
    }

    // Scalable DB-level availability filter when caller supplies startDate & endDate
    if (startDateRaw && endDateRaw) {
      const reqStart = new Date(startDateRaw);
      const reqEnd = new Date(endDateRaw);
      if (
        !Number.isNaN(reqStart.getTime()) &&
        !Number.isNaN(reqEnd.getTime()) &&
        reqEnd >= reqStart
      ) {
        where.bookings = {
          none: {
            status: { in: ACTIVE_BOOKING_STATUSES },
            startDate: { lte: reqEnd },
            endDate: { gte: reqStart },
          },
        };
        where.blockedDates = {
          none: {
            date: { gte: reqStart, lte: reqEnd },
          },
        };
      }
    }

    const orderBy: any =
      sort === 'price_low'
        ? { dailyPrice: 'asc' }
        : sort === 'price_high'
        ? { dailyPrice: 'desc' }
        : { bookingCount: 'desc' };

    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const todayEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);

    const rows = await this.prisma.product.findMany({
      where,
      orderBy,
      include: {
        images: { orderBy: { sortOrder: 'asc' } },
        category: true,
        owner: { select: { id: true, name: true, rating: true, kycStatus: true } },
        bookings: {
          where: {
            status: { in: ACTIVE_BOOKING_STATUSES },
            endDate: { gte: todayStart },
          },
          select: { startDate: true, endDate: true },
          orderBy: { startDate: 'asc' },
          take: 5,
        },
      },
    });

    // Compute rounded distanceKm, live availability & strip private lat/lng + raw bookings
    let mapped = rows.map(({ lat, lng, bookings, ...pub }) => {
      const distanceKm =
        hasCoords && lat != null && lng != null ? haversineKm(userLat, userLng, lat, lng) : null;

      let isBookedNow = false;
      let nextAvailableDate: string | null = null;
      if (bookings.length > 0) {
        const coversToday = bookings.find(
          (b) => b.startDate <= todayEnd && b.endDate >= todayStart,
        );
        if (coversToday) {
          isBookedNow = true;
          // Walk contiguous back-to-back active bookings to report accurate next free day
          let freeAfter = new Date(coversToday.endDate);
          freeAfter.setDate(freeAfter.getDate() + 1);
          freeAfter.setHours(0, 0, 0, 0);
          for (const b of bookings) {
            const bStart = new Date(b.startDate);
            bStart.setHours(0, 0, 0, 0);
            const bEnd = new Date(b.endDate);
            bEnd.setHours(0, 0, 0, 0);
            if (bStart <= freeAfter && bEnd >= freeAfter) {
              freeAfter = new Date(bEnd);
              freeAfter.setDate(freeAfter.getDate() + 1);
            }
          }
          nextAvailableDate = freeAfter.toISOString();
        }
      }

      return {
        ...pub,
        distanceKm,
        isBookedNow,
        nextAvailableDate,
      };
    });

    if (hasRadius) {
      mapped = mapped.filter((p) => p.distanceKm !== null && p.distanceKm <= radiusKm);
    }

    if (sort === 'nearest' && hasCoords) {
      mapped.sort((a, b) => {
        if (a.distanceKm === null && b.distanceKm === null) return 0;
        if (a.distanceKm === null) return 1;
        if (b.distanceKm === null) return -1;
        return a.distanceKm - b.distanceKm;
      });
    }

    return mapped;
  }

  @Get('products/:id')
  async getProduct(@Param('id') id: string) {
    const product = await this.prisma.product.findUnique({
      where: { id },
      include: {
        images: { orderBy: { sortOrder: 'asc' } },
        category: true,
        blockedDates: true,
        owner: {
          select: {
            id: true,
            name: true,
            avatarUrl: true,
            rating: true,
            reviewCount: true,
            kycStatus: true,
            verifiedMobile: true,
          },
        },
        reviews: {
          include: { reviewer: { select: { id: true, name: true } } },
          orderBy: { createdAt: 'desc' },
        },
        bookings: {
          where: { status: { in: ACTIVE_BOOKING_STATUSES } },
          select: { startDate: true, endDate: true, status: true },
        },
      },
    });
    if (!product) throw new NotFoundException('Product not found');
    // Do not expose exact owner coordinates publicly
    const { lat: _lat, lng: _lng, ...publicProduct } = product;
    return publicProduct;
  }

  // ---- PRESIGNED MEDIA UPLOAD ----

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @ApiOperation({ summary: 'Generate signed Cloudinary direct upload parameters' })
  @Post('uploads/presign')
  presignUpload(@CurrentUser() user: AuthPayload, @Body() dto: PresignUploadDto) {
    let cloudName = process.env.CLOUDINARY_CLOUD_NAME?.trim() || '';
    let apiKey = process.env.CLOUDINARY_API_KEY?.trim() || '';
    let apiSecret = process.env.CLOUDINARY_API_SECRET?.trim() || '';

    // Also accept single CLOUDINARY_URL=cloudinary://<api_key>:<api_secret>@<cloud_name>
    if ((!cloudName || !apiKey || !apiSecret) && process.env.CLOUDINARY_URL?.trim()) {
      try {
        const parsed = new URL(process.env.CLOUDINARY_URL.trim());
        cloudName = cloudName || parsed.hostname;
        apiKey = apiKey || decodeURIComponent(parsed.username);
        apiSecret = apiSecret || decodeURIComponent(parsed.password);
      } catch {
        throw new BadRequestException('Invalid CLOUDINARY_URL format in server configuration.');
      }
    }

    if (!cloudName || !apiKey || !apiSecret) {
      throw new ServiceUnavailableException(
        'Cloudinary is not configured yet. Set CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET in Usrexo-Backend/.env.',
      );
    }

    const safeFolder = (dto.folder ?? 'products').replace(/[^a-zA-Z0-9_-]/g, '') || 'products';
    const ext = dto.fileName.split('.').pop()?.toLowerCase().replace(/[^a-z0-9]/g, '') || 'jpg';
    const timestamp = Math.floor(Date.now() / 1000);
    const folder = `usrexo/${safeFolder}/${user.sub}`;
    const publicId = `${Date.now()}-${randomBytes(6).toString('hex')}`;

    // Cloudinary requires signed parameters sorted alphabetically, concatenated with apiSecret, SHA-1 hashed
    const paramsToSign = `folder=${folder}&public_id=${publicId}&timestamp=${timestamp}`;
    const signature = createHash('sha1').update(`${paramsToSign}${apiSecret}`).digest('hex');

    return {
      provider: 'cloudinary',
      cloudName,
      apiKey,
      timestamp,
      signature,
      folder,
      publicId,
      contentType: dto.contentType,
      uploadUrl: `https://api.cloudinary.com/v1_1/${cloudName}/image/upload`,
      publicUrl: `https://res.cloudinary.com/${cloudName}/image/upload/${folder}/${publicId}.${ext}`,
      expiresInSeconds: 3600,
    };
  }

  // ---- PROFILE & ADDRESSES ----

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @Get('me')
  getMe(@CurrentUser() user: AuthPayload) {
    return this.prisma.user.findUnique({
      where: { id: user.sub },
      select: {
        id: true,
        phone: true,
        email: true,
        name: true,
        avatarUrl: true,
        location: true,
        verifiedMobile: true,
        basicVerified: true,
        kycStatus: true,
        isOwnerEnabled: true,
        role: true,
        status: true,
        rating: true,
        reviewCount: true,
        totalEarnings: true,
        payoutMethod: true,
        payoutUpiId: true,
        payoutAccountName: true,
        payoutAccountNumber: true,
        payoutIfsc: true,
        createdAt: true,
        addresses: { orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }] },
      },
    });
  }

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @Patch('me')
  async updateMe(@CurrentUser() user: AuthPayload, @Body() body: UpdateProfileDto) {
    const normalizedPhone = body.phone ? normalizePhone(body.phone) : undefined;
    try {
      return await this.prisma.user.update({
        where: { id: user.sub },
        data: {
          ...(body.name ? { name: body.name.trim() } : {}),
          ...(body.email !== undefined ? { email: body.email?.trim().toLowerCase() } : {}),
          ...(normalizedPhone ? { phone: normalizedPhone } : {}),
          ...(body.location ? { location: body.location.trim() } : {}),
          ...(body.avatarUrl !== undefined ? { avatarUrl: body.avatarUrl?.trim() || null } : {}),
          ...(body.isOwnerEnabled !== undefined ? { isOwnerEnabled: body.isOwnerEnabled } : {}),
          basicVerified: true,
        },
        select: {
          id: true,
          name: true,
          phone: true,
          email: true,
          avatarUrl: true,
          location: true,
          verifiedMobile: true,
          isOwnerEnabled: true,
          basicVerified: true,
          kycStatus: true,
        },
      });
    } catch (e: any) {
      if (e?.code === 'P2002') {
        throw new ConflictException('That email or mobile number is already linked to another account.');
      }
      throw e;
    }
  }

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @ApiOperation({ summary: 'Permanently delete & anonymize current user account (Play Store / App Store requirement)' })
  @Delete('me')
  async deleteMe(@CurrentUser() user: AuthPayload) {
    const account = await this.prisma.user.findUnique({
      where: { id: user.sub },
      select: { id: true, role: true },
    });
    if (!account) throw new NotFoundException('Account not found');
    if (account.role !== UserRole.USER) {
      throw new ForbiddenException('Admin accounts cannot be deleted from the mobile app.');
    }

    const activeStatuses: BookingStatus[] = [
      BookingStatus.PENDING,
      BookingStatus.ACCEPTED,
      BookingStatus.PAYMENT_PENDING,
      BookingStatus.CONFIRMED,
      BookingStatus.ACTIVE,
      BookingStatus.RETURN_PENDING,
      BookingStatus.DISPUTED,
    ];

    const [activeBooking, pendingPayout] = await Promise.all([
      this.prisma.booking.findFirst({
        where: {
          OR: [{ renterId: user.sub }, { ownerId: user.sub }],
          status: { in: activeStatuses },
        },
        select: { code: true },
      }),
      this.prisma.payout.findFirst({
        where: {
          ownerId: user.sub,
          status: { in: [PayoutStatus.PENDING, PayoutStatus.PROCESSING] },
        },
        select: { id: true },
      }),
    ]);

    if (activeBooking) {
      throw new ConflictException(
        `Please finish or cancel active booking ${activeBooking.code} before deleting your account.`,
      );
    }
    if (pendingPayout) {
      throw new ConflictException(
        'You have pending payouts being processed. Please wait until payout settles before deleting your account.',
      );
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.product.updateMany({
        where: { ownerId: user.sub, status: { in: [ListingStatus.APPROVED, ListingStatus.PENDING_APPROVAL] } },
        data: { status: ListingStatus.PAUSED },
      });
      await tx.address.deleteMany({ where: { userId: user.sub } });
      await tx.user.update({
        where: { id: user.sub },
        data: {
          name: 'Deleted User',
          phone: null,
          email: null,
          googleId: null,
          appleId: null,
          firebaseUid: null,
          avatarUrl: null,
          passwordHash: null,
          fcmTokens: [],
          location: '',
          isOwnerEnabled: false,
          verifiedMobile: false,
          payoutMethod: null,
          payoutUpiId: null,
          payoutAccountName: null,
          payoutAccountNumber: null,
          payoutIfsc: null,
          status: UserStatus.SUSPENDED,
        },
      });
    });

    this.invalidateHomeCache();
    return { deleted: true };
  }

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @ApiOperation({ summary: 'Save owner payout destination (UPI ID or Bank Account + IFSC)' })
  @Patch('me/payout-details')
  async updatePayoutDetails(@CurrentUser() user: AuthPayload, @Body() body: UpdatePayoutDetailsDto) {
    if (body.method === 'UPI') {
      const upi = (body.upiId ?? '').trim();
      if (!/^[a-zA-Z0-9._-]{2,64}@[a-zA-Z]{2,32}$/.test(upi)) {
        throw new BadRequestException('Enter a valid UPI ID (e.g. name@okaxis)');
      }
      const updated = await this.prisma.user.update({
        where: { id: user.sub },
        data: {
          payoutMethod: 'UPI',
          payoutUpiId: upi,
          payoutAccountName: null,
          payoutAccountNumber: null,
          payoutIfsc: null,
        },
        select: {
          id: true,
          payoutMethod: true,
          payoutUpiId: true,
          payoutAccountName: true,
          payoutAccountNumber: true,
          payoutIfsc: true,
        },
      });
      await this.prisma.payout.updateMany({
        where: {
          ownerId: user.sub,
          status: { in: [PayoutStatus.PENDING, PayoutStatus.PROCESSING, PayoutStatus.ON_HOLD] },
        },
        data: { bankAccount: `UPI: ${upi}` },
      });
      return updated;
    }

    const accountName = (body.accountName ?? '').trim();
    const accountNumber = (body.accountNumber ?? '').replace(/\s+/g, '');
    const ifsc = (body.ifsc ?? '').trim().toUpperCase();
    if (accountName.length < 2) {
      throw new BadRequestException('Enter the account holder name');
    }
    if (!/^\d{9,18}$/.test(accountNumber)) {
      throw new BadRequestException('Enter a valid bank account number (9–18 digits)');
    }
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) {
      throw new BadRequestException('Enter a valid 11-character IFSC code (e.g. HDFC0001234)');
    }

    const updated = await this.prisma.user.update({
      where: { id: user.sub },
      data: {
        payoutMethod: 'BANK',
        payoutUpiId: null,
        payoutAccountName: accountName,
        payoutAccountNumber: accountNumber,
        payoutIfsc: ifsc,
      },
      select: {
        id: true,
        payoutMethod: true,
        payoutUpiId: true,
        payoutAccountName: true,
        payoutAccountNumber: true,
        payoutIfsc: true,
      },
    });
    await this.prisma.payout.updateMany({
      where: {
        ownerId: user.sub,
        status: { in: [PayoutStatus.PENDING, PayoutStatus.PROCESSING, PayoutStatus.ON_HOLD] },
      },
      data: { bankAccount: `A/C ••••${accountNumber.slice(-4)} (${ifsc})` },
    });
    return updated;
  }

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @ApiOperation({ summary: 'Register device FCM token for push notifications' })
  @Post('me/fcm-token')
  async registerFcmToken(@CurrentUser() user: AuthPayload, @Body() dto: RegisterFcmTokenDto) {
    const token = dto.token.trim();
    const existing = await this.prisma.user.findUnique({
      where: { id: user.sub },
      select: { fcmTokens: true },
    });
    const current = existing?.fcmTokens ?? [];
    if (!current.includes(token)) {
      await this.prisma.user.update({
        where: { id: user.sub },
        data: { fcmTokens: [...current, token].slice(-10) },
      });
    }
    return { registered: true };
  }

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @ApiOperation({ summary: 'Remove device FCM token on logout' })
  @Delete('me/fcm-token')
  async removeFcmToken(@CurrentUser() user: AuthPayload, @Body() dto: RegisterFcmTokenDto) {
    const token = dto.token.trim();
    const existing = await this.prisma.user.findUnique({
      where: { id: user.sub },
      select: { fcmTokens: true },
    });
    await this.prisma.user.update({
      where: { id: user.sub },
      data: { fcmTokens: (existing?.fcmTokens ?? []).filter((t) => t !== token) },
    });
    return { removed: true };
  }

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @Post('me/addresses')
  async addAddress(@CurrentUser() user: AuthPayload, @Body() body: CreateAddressDto) {
    return this.prisma.$transaction(async (tx) => {
      if (body.isDefault) {
        await tx.address.updateMany({ where: { userId: user.sub }, data: { isDefault: false } });
      }
      return tx.address.create({ data: { ...body, userId: user.sub } });
    });
  }

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @Delete('me/addresses/:id')
  removeAddress(@CurrentUser() user: AuthPayload, @Param('id') id: string) {
    return this.prisma.address.deleteMany({ where: { id, userId: user.sub } });
  }

  // ---- OWNER LISTINGS CRUD ----

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @Get('owner/listings')
  getMyListings(@CurrentUser() user: AuthPayload) {
    return this.prisma.product.findMany({
      where: { ownerId: user.sub },
      include: { images: { orderBy: { sortOrder: 'asc' } }, category: true },
      orderBy: { createdAt: 'desc' },
    });
  }

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @Post('owner/listings')
  async createListing(@CurrentUser() user: AuthPayload, @Body() body: CreateListingDto) {
    this.invalidateHomeCache();
    if (!body.ownershipDeclared) {
      throw new BadRequestException('Ownership declaration is required');
    }
    const category = await this.prisma.category.findUnique({ where: { id: body.categoryId } });
    if (!category) throw new NotFoundException('Category not found');

    const start = new Date(body.availabilityStart);
    const end = new Date(body.availabilityEnd);
    if (end < start) throw new BadRequestException('Availability end date must follow start date');

    const settings = await this.prisma.platformSetting.findUnique({ where: { id: 1 } });
    const status =
      settings?.autoApproveListings && !category.requiresVerification
        ? ListingStatus.APPROVED
        : ListingStatus.PENDING_APPROVAL;

    return this.prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: user.sub }, data: { isOwnerEnabled: true } });
      return tx.product.create({
        data: {
          ownerId: user.sub,
          categoryId: body.categoryId,
          name: body.name.trim(),
          description: body.description.trim(),
          hourlyPrice: body.hourlyPrice,
          dailyPrice: body.dailyPrice,
          weeklyPrice: body.weeklyPrice,
          securityDeposit: body.securityDeposit,
          location: body.location.trim(),
          city: body.city?.trim() || body.location.split(',')[0].trim(),
          ...(body.lat !== undefined ? { lat: body.lat } : {}),
          ...(body.lng !== undefined ? { lng: body.lng } : {}),
          minRentalDays: body.minRentalDays ?? 1,
          pickupMethod: body.pickupMethod ?? PickupMethod.OWNER_PICKUP,
          condition: body.condition ?? ProductCondition.LIKE_NEW,
          instructions: body.instructions?.trim() ?? '',
          ownershipDeclared: true,
          availabilityStart: start,
          availabilityEnd: end,
          status,
          images: { create: body.images.map((url, sortOrder) => ({ url, sortOrder })) },
        },
        include: { images: { orderBy: { sortOrder: 'asc' } }, category: true },
      });
    });
  }

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @Patch('owner/listings/:id')
  async updateListing(
    @CurrentUser() user: AuthPayload,
    @Param('id') id: string,
    @Body() body: UpdateListingDto,
  ) {
    this.invalidateHomeCache();
    const product = await this.prisma.product.findUnique({ where: { id } });
    if (!product || product.ownerId !== user.sub) throw new ForbiddenException('Not listing owner');

    const settings = await this.prisma.platformSetting.findUnique({ where: { id: 1 } });
    const criticalChanged = Boolean(body.name || body.description || body.categoryId || body.images);
    const resubmitRejected = product.status === ListingStatus.REJECTED;
    const nextStatus = resubmitRejected
      ? ListingStatus.PENDING_APPROVAL
      : criticalChanged && !settings?.autoApproveListings && product.status === ListingStatus.APPROVED
      ? ListingStatus.PENDING_APPROVAL
      : product.status;

    return this.prisma.$transaction(async (tx) => {
      if (body.images) {
        await tx.productImage.deleteMany({ where: { productId: id } });
      }
      return tx.product.update({
        where: { id },
        data: {
          ...(body.name ? { name: body.name.trim() } : {}),
          ...(body.categoryId ? { categoryId: body.categoryId } : {}),
          ...(body.description ? { description: body.description.trim() } : {}),
          ...(body.hourlyPrice !== undefined ? { hourlyPrice: body.hourlyPrice } : {}),
          ...(body.dailyPrice !== undefined ? { dailyPrice: body.dailyPrice } : {}),
          ...(body.weeklyPrice !== undefined ? { weeklyPrice: body.weeklyPrice } : {}),
          ...(body.minRentalDays !== undefined ? { minRentalDays: body.minRentalDays } : {}),
          ...(body.securityDeposit !== undefined ? { securityDeposit: body.securityDeposit } : {}),
          ...(body.location ? { location: body.location.trim() } : {}),
          ...(body.city ? { city: body.city.trim() } : {}),
          ...(body.lat !== undefined ? { lat: body.lat } : {}),
          ...(body.lng !== undefined ? { lng: body.lng } : {}),
          ...(body.pickupMethod ? { pickupMethod: body.pickupMethod } : {}),
          ...(body.condition ? { condition: body.condition } : {}),
          ...(body.instructions !== undefined ? { instructions: body.instructions.trim() } : {}),
          ...(body.availabilityStart ? { availabilityStart: new Date(body.availabilityStart) } : {}),
          ...(body.availabilityEnd ? { availabilityEnd: new Date(body.availabilityEnd) } : {}),
          status: nextStatus,
          ...(resubmitRejected ? { rejectionReason: null } : {}),
          ...(body.images
            ? { images: { create: body.images.map((url, sortOrder) => ({ url, sortOrder })) } }
            : {}),
        },
        include: { images: { orderBy: { sortOrder: 'asc' } }, category: true },
      });
    });
  }

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @Patch('owner/listings/:id/status')
  async toggleListingStatus(
    @CurrentUser() user: AuthPayload,
    @Param('id') id: string,
    @Body() body: ToggleListingStatusDto,
  ) {
    this.invalidateHomeCache();
    const product = await this.prisma.product.findUnique({ where: { id } });
    if (!product || product.ownerId !== user.sub) throw new ForbiddenException('Not listing owner');
    if (body.status !== ListingStatus.PAUSED && body.status !== ListingStatus.APPROVED) {
      throw new BadRequestException('Owners can only pause or resume listings');
    }
    if (product.status === ListingStatus.SUSPENDED || product.status === ListingStatus.REJECTED) {
      throw new ForbiddenException('Suspended or rejected listings must be reviewed by Admin');
    }
    return this.prisma.product.update({ where: { id }, data: { status: body.status } });
  }

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @Delete('owner/listings/:id')
  async deleteListing(@CurrentUser() user: AuthPayload, @Param('id') id: string) {
    this.invalidateHomeCache();
    const product = await this.prisma.product.findUnique({ where: { id } });
    if (!product || product.ownerId !== user.sub) throw new ForbiddenException('Not listing owner');

    const activeCount = await this.prisma.booking.count({
      where: {
        productId: id,
        status: { in: [BookingStatus.PENDING, ...ACTIVE_BOOKING_STATUSES, BookingStatus.DISPUTED] },
      },
    });
    if (activeCount > 0) {
      throw new ConflictException('Cannot delete a listing with active or pending bookings. Pause it instead.');
    }
    await this.prisma.product.delete({ where: { id } });
    return { deleted: true, id };
  }

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @ApiOperation({ summary: 'Get owner-blocked dates and active booked ranges for a listing' })
  @Get('owner/listings/:id/blocked-dates')
  async getListingBlockedDates(@CurrentUser() user: AuthPayload, @Param('id') id: string) {
    const product = await this.prisma.product.findUnique({ where: { id }, select: { ownerId: true } });
    if (!product || product.ownerId !== user.sub) throw new ForbiddenException('Not listing owner');

    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);

    const [blockedDates, bookedRanges] = await Promise.all([
      this.prisma.productAvailability.findMany({
        where: { productId: id, date: { gte: today } },
        orderBy: { date: 'asc' },
      }),
      this.prisma.booking.findMany({
        where: {
          productId: id,
          status: { in: ACTIVE_BOOKING_STATUSES },
          endDate: { gte: today },
        },
        select: { id: true, code: true, startDate: true, endDate: true, status: true },
        orderBy: { startDate: 'asc' },
      }),
    ]);

    return { blockedDates, bookedRanges };
  }

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @ApiOperation({ summary: 'Block one or more calendar dates for personal use / maintenance' })
  @Post('owner/listings/:id/blocked-dates')
  async addListingBlockedDates(
    @CurrentUser() user: AuthPayload,
    @Param('id') id: string,
    @Body() body: { startDate?: string; endDate?: string; reason?: string },
  ) {
    const product = await this.prisma.product.findUnique({ where: { id }, select: { ownerId: true } });
    if (!product || product.ownerId !== user.sub) throw new ForbiddenException('Not listing owner');

    const startRaw = (body.startDate ?? '').trim();
    const endRaw = (body.endDate ?? startRaw).trim();
    if (!startRaw) throw new BadRequestException('startDate is required');

    const start = new Date(`${startRaw.slice(0, 10)}T00:00:00.000Z`);
    const end = new Date(`${endRaw.slice(0, 10)}T00:00:00.000Z`);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) {
      throw new BadRequestException('Provide a valid date range');
    }

    const daysDiff = Math.floor((end.getTime() - start.getTime()) / (24 * 3600 * 1000)) + 1;
    if (daysDiff > 90) {
      throw new BadRequestException('You can block up to 90 days at a time');
    }

    const overlap = await this.prisma.booking.findFirst({
      where: {
        productId: id,
        status: { in: ACTIVE_BOOKING_STATUSES },
        startDate: { lte: new Date(`${endRaw.slice(0, 10)}T23:59:59.999Z`) },
        endDate: { gte: start },
      },
      select: { code: true },
    });
    if (overlap) {
      throw new ConflictException(
        `Cannot block dates that overlap active booking ${overlap.code}.`,
      );
    }

    const reason = (body.reason ?? '').trim().slice(0, 120) || 'Blocked by owner';
    const rows: { productId: string; date: Date; reason: string }[] = [];
    for (let i = 0; i < daysDiff; i++) {
      const d = new Date(start.getTime() + i * 24 * 3600 * 1000);
      rows.push({ productId: id, date: d, reason });
    }

    await this.prisma.productAvailability.createMany({
      data: rows,
      skipDuplicates: true,
    });
    this.invalidateHomeCache();

    return { added: rows.length };
  }

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @ApiOperation({ summary: 'Unblock a previously blocked calendar date' })
  @Delete('owner/listings/:id/blocked-dates/:dateId')
  async removeListingBlockedDate(
    @CurrentUser() user: AuthPayload,
    @Param('id') id: string,
    @Param('dateId') dateId: string,
  ) {
    const product = await this.prisma.product.findUnique({ where: { id }, select: { ownerId: true } });
    if (!product || product.ownerId !== user.sub) throw new ForbiddenException('Not listing owner');

    await this.prisma.productAvailability.deleteMany({
      where: { id: dateId, productId: id },
    });
    this.invalidateHomeCache();
    return { deleted: true, id: dateId };
  }

  // ---- BOOKING QUOTE (PUBLIC, SINGLE SOURCE OF TRUTH) ----

  @ApiOperation({ summary: 'Preview booking price and availability (server-side best-price engine)' })
  @Post('bookings/quote')
  async quoteBooking(@Body() body: BookingQuoteDto) {
    const start = new Date(body.startDate);
    const end = body.mode === 'HOURLY' ? start : new Date(body.endDate);
    if (end < start) {
      throw new BadRequestException('End date must be on or after start date');
    }

    const product = await this.prisma.product.findUnique({
      where: { id: body.productId },
      select: {
        id: true,
        status: true,
        dailyPrice: true,
        hourlyPrice: true,
        weeklyPrice: true,
        securityDeposit: true,
        minRentalDays: true,
      },
    });
    if (!product || product.status !== ListingStatus.APPROVED) {
      throw new NotFoundException('Product not available for booking');
    }

    const pricing = calculateBookingPrice({
      product,
      startDate: start,
      endDate: end,
      mode: body.mode ?? 'DATE',
      hours: body.hours,
    });

    const [blocked, overlap] = await Promise.all([
      this.prisma.productAvailability.findFirst({
        where: { productId: product.id, date: { gte: start, lte: pricing.effectiveEndDate } },
        select: { id: true },
      }),
      this.prisma.booking.findFirst({
        where: {
          productId: product.id,
          status: { in: ACTIVE_BOOKING_STATUSES },
          startDate: { lte: pricing.effectiveEndDate },
          endDate: { gte: start },
        },
        select: { id: true },
      }),
    ]);

    const conflictReason = blocked
      ? 'Selected dates include owner-blocked dates.'
      : overlap
      ? 'Selected dates overlap an existing booking. Please choose different dates.'
      : null;

    return {
      available: !conflictReason && !pricing.validationError,
      conflictReason,
      appliedPlan: pricing.appliedPlan,
      daySpan: pricing.daySpan,
      quantity: pricing.quantity,
      ratePerUnit: pricing.ratePerUnit,
      breakdownLabel: pricing.breakdownLabel,
      weeklyTip: pricing.weeklyTip,
      rentalSubtotal: pricing.rentalSubtotal,
      dailyEquivalentTotal: pricing.dailyEquivalentTotal,
      savings: pricing.savings,
      securityDeposit: pricing.securityDeposit,
      totalPayable: pricing.totalPayable,
      hourlyEnabled: pricing.hourlyEnabled,
      minRentalDays: pricing.minRentalDays,
      validationError: pricing.validationError,
    };
  }

  // ---- BOOKING LIFECYCLE (TRANSACTIONAL + OVERLAP SAFE) ----

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @Post('bookings')
  async createBooking(@CurrentUser() user: AuthPayload, @Body() body: CreateBookingDto) {
    const start = new Date(body.startDate);
    const end = body.mode === 'HOURLY' ? start : new Date(body.endDate);
    if (end < start) throw new BadRequestException('End date must be on or after start date');

    const created = await this.prisma.$transaction(async (tx) => {
      const product = await tx.product.findUnique({ where: { id: body.productId } });
      if (!product || product.status !== ListingStatus.APPROVED) {
        throw new NotFoundException('Product not available for booking');
      }
      if (product.ownerId === user.sub) {
        throw new BadRequestException('You cannot book your own listing');
      }

      const pricing = calculateBookingPrice({
        product,
        startDate: start,
        endDate: end,
        mode: body.mode,
        hours: body.hours,
        rentalUnit: body.rentalUnit,
        quantity: body.quantity,
      });
      if (pricing.validationError) {
        throw new BadRequestException(pricing.validationError);
      }

      const blocked = await tx.productAvailability.findFirst({
        where: { productId: product.id, date: { gte: start, lte: pricing.effectiveEndDate } },
      });
      if (blocked) {
        throw new BadRequestException('Selected dates include owner-blocked dates');
      }

      const overlap = await tx.booking.findFirst({
        where: {
          productId: product.id,
          status: { in: ACTIVE_BOOKING_STATUSES },
          startDate: { lte: pricing.effectiveEndDate },
          endDate: { gte: start },
        },
      });
      if (overlap) throw new BadRequestException('Selected dates overlap an existing booking');

      const settings = await tx.platformSetting.findUnique({ where: { id: 1 } });

      const allowedPickup =
        product.pickupMethod === PickupMethod.BOTH_OPTIONS
          ? body.pickupMethod ?? PickupMethod.OWNER_PICKUP
          : product.pickupMethod;

      const rentalSubtotal = pricing.rentalSubtotal;
      const commissionRate = settings?.commissionPercent ?? 10;
      const platformCommission = Math.round((rentalSubtotal * commissionRate) / 100);
      const paymentFee = Math.round((rentalSubtotal * (settings?.paymentFeePercent ?? 2)) / 100);
      const ownerEarnings = rentalSubtotal - platformCommission;
      const totalPayable = pricing.totalPayable;

      const booking = await tx.booking.create({
        data: {
          code: 'USX-' + Math.floor(2500 + Math.random() * 6999),
          productId: product.id,
          renterId: user.sub,
          ownerId: product.ownerId,
          startDate: start,
          endDate: pricing.effectiveEndDate,
          rentalUnit: pricing.appliedPlan,
          quantity: pricing.quantity,
          pickupMethod: allowedPickup,
          ratePerUnit: pricing.ratePerUnit,
          rentalSubtotal,
          commissionRate,
          platformCommission,
          paymentFee,
          ownerEarnings,
          securityDeposit: pricing.securityDeposit,
          totalPayable,
          status: BookingStatus.PENDING,
          handoverOtp: otp4(),
          returnOtp: otp4(),
          respondBy: new Date(Date.now() + 12 * 3600 * 1000),
          timeline: {
            create: { status: 'PENDING', note: 'Booking request submitted', actorId: user.sub },
          },
        },
        include: { timeline: true },
      });

      await tx.notification.create({
        data: {
          userId: product.ownerId,
          title: 'New booking request',
          message: `You have a new booking request ${booking.code} for ${product.name}.`,
          type: NotificationType.BOOKING,
          bookingId: booking.id,
        },
      });

      return { booking, productName: product.name };
    });

    await this.push.sendToUser(
      created.booking.ownerId,
      'New booking request',
      `Booking ${created.booking.code} for ${created.productName}. Respond within 12 hours.`,
      { type: 'BOOKING', bookingId: created.booking.id },
    );

    return created.booking;
  }

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @Get('bookings')
  listMyBookings(@CurrentUser() user: AuthPayload, @Query('as') role?: 'renter' | 'owner') {
    const where = role === 'owner' ? { ownerId: user.sub } : { renterId: user.sub };
    return this.prisma.booking.findMany({
      where,
      include: {
        product: { include: { images: { orderBy: { sortOrder: 'asc' } } } },
        renter: { select: { id: true, name: true, phone: true } },
        owner: { select: { id: true, name: true, phone: true } },
        timeline: { orderBy: { createdAt: 'asc' } },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @Get('bookings/:id')
  async getBookingDetail(@CurrentUser() user: AuthPayload, @Param('id') id: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { id },
      include: {
        product: { include: { images: { orderBy: { sortOrder: 'asc' } }, category: true } },
        renter: { select: { id: true, name: true, phone: true, rating: true } },
        owner: { select: { id: true, name: true, phone: true, rating: true } },
        payment: true,
        payout: true,
        reviews: true,
        timeline: { orderBy: { createdAt: 'asc' } },
      },
    });
    if (!booking) throw new NotFoundException('Booking not found');
    if (booking.renterId !== user.sub && booking.ownerId !== user.sub) {
      throw new ForbiddenException('You do not have access to this booking');
    }
    return booking;
  }

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @Post('bookings/:id/owner-respond')
  async ownerRespond(
    @CurrentUser() user: AuthPayload,
    @Param('id') id: string,
    @Body() body: OwnerRespondBookingDto,
  ) {
    const booking = await this.prisma.booking.findUnique({ where: { id } });
    if (!booking || booking.ownerId !== user.sub) {
      throw new ForbiddenException('Only the product owner can confirm or reject');
    }
    if (booking.status !== BookingStatus.PENDING) {
      throw new BadRequestException('Booking is not pending');
    }

    const nextStatus =
      body.decision === 'accept' ? BookingStatus.PAYMENT_PENDING : BookingStatus.REJECTED;

    try {
      return await this.prisma.$transaction(async (tx) => {
        if (body.decision === 'accept') {
          const [blocked, overlap] = await Promise.all([
            tx.productAvailability.findFirst({
              where: {
                productId: booking.productId,
                date: { gte: booking.startDate, lte: booking.endDate },
              },
              select: { id: true },
            }),
            tx.booking.findFirst({
              where: {
                id: { not: booking.id },
                productId: booking.productId,
                status: { in: ACTIVE_BOOKING_STATUSES },
                startDate: { lte: booking.endDate },
                endDate: { gte: booking.startDate },
              },
              select: { id: true, code: true },
            }),
          ]);
          if (blocked) {
            throw new ConflictException(
              'These dates are currently blocked on your calendar. Unblock them or decline this request.',
            );
          }
          if (overlap) {
            throw new ConflictException(
              `These dates are already reserved for booking ${overlap.code}. Please decline this request or coordinate different dates.`,
            );
          }
        }

        const updated = await tx.booking.update({
          where: { id },
          data: {
            status: nextStatus,
            paymentDueBy: body.decision === 'accept' ? new Date(Date.now() + 24 * 3600 * 1000) : null,
            timeline: {
              create:
                body.decision === 'accept'
                  ? [
                      { status: 'ACCEPTED', note: 'Owner accepted booking request', actorId: user.sub },
                      {
                        status: 'PAYMENT_PENDING',
                        note: `Awaiting payment of ₹${booking.totalPayable}`,
                        actorId: user.sub,
                      },
                    ]
                  : [{ status: 'REJECTED', note: 'Owner declined booking request', actorId: user.sub }],
            },
          },
          include: { timeline: true },
        });

        await tx.notification.create({
          data: {
            userId: booking.renterId,
            title: body.decision === 'accept' ? 'Booking accepted! Pay to confirm' : 'Booking declined',
            message:
              body.decision === 'accept'
                ? `Booking ${booking.code} was accepted. Complete payment within 24 hrs to unlock Handover OTP.`
                : `Booking ${booking.code} was declined by the owner.`,
            type: NotificationType.BOOKING,
            bookingId: booking.id,
          },
        });
        await this.push.sendToUser(
          booking.renterId,
          body.decision === 'accept' ? 'Booking accepted!' : 'Booking declined',
          `Update for booking ${booking.code}`,
          { type: 'BOOKING', bookingId: booking.id },
        );
        return updated;
      });
    } catch (err: any) {
      if (err instanceof ConflictException) throw err;
      const msg = String(err?.message || '');
      if (err?.code === '23P01' || msg.includes('no_overlapping_active_bookings')) {
        throw new ConflictException(
          'These dates were just reserved for another booking. Please decline this request.',
        );
      }
      throw err;
    }
  }

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @ApiOperation({ summary: 'Create a Razorpay order for a PAYMENT_PENDING booking' })
  @Post('bookings/:id/razorpay-order')
  async createRazorpayOrder(@CurrentUser() user: AuthPayload, @Param('id') id: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { id },
      include: {
        renter: { select: { name: true, email: true, phone: true } },
        product: { select: { name: true } },
      },
    });
    if (!booking || booking.renterId !== user.sub) {
      throw new ForbiddenException('Not the renter');
    }
    if (booking.status !== BookingStatus.PAYMENT_PENDING && booking.status !== BookingStatus.ACCEPTED) {
      throw new BadRequestException('Booking is not awaiting payment');
    }

    const keyId = process.env.RAZORPAY_KEY_ID?.trim() || '';
    const keySecret = process.env.RAZORPAY_KEY_SECRET?.trim() || '';
    if (!keyId || !keySecret) {
      return {
        configured: false,
        amount: booking.totalPayable * 100,
        currency: 'INR',
      };
    }

    const authHeader = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
    const res = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: {
        Authorization: `Basic ${authHeader}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        amount: booking.totalPayable * 100, // INR -> paise
        currency: 'INR',
        receipt: booking.code.slice(0, 40),
        notes: {
          bookingId: booking.id,
          bookingCode: booking.code,
          renterId: user.sub,
        },
      }),
    });

    if (!res.ok) {
      const errBody = await res.text();
      throw new BadRequestException(`Razorpay order creation failed: ${errBody}`);
    }

    const order = (await res.json()) as { id: string; amount: number; currency: string };
    return {
      configured: true,
      keyId,
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      name: 'Usrexo',
      description: `${booking.product?.name ?? 'Rental'} (${booking.code})`,
      prefill: {
        name: booking.renter?.name ?? '',
        email: booking.renter?.email ?? '',
        contact: booking.renter?.phone?.replace(/\s+/g, '') ?? '',
      },
    };
  }

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @Post('bookings/:id/pay')
  async payBooking(
    @CurrentUser() user: AuthPayload,
    @Param('id') id: string,
    @Body() body: PayBookingDto,
  ) {
    const booking = await this.prisma.booking.findUnique({ where: { id } });
    if (!booking || booking.renterId !== user.sub) throw new ForbiddenException('Not the renter');
    if (booking.status !== BookingStatus.PAYMENT_PENDING && booking.status !== BookingStatus.ACCEPTED) {
      throw new BadRequestException('Booking is not awaiting payment');
    }

    const keySecret = process.env.RAZORPAY_KEY_SECRET?.trim() || '';
    const keyId = process.env.RAZORPAY_KEY_ID?.trim() || '';
    let gatewayRef = 'RZP_' + randomBytes(6).toString('hex').toUpperCase();

    if (keyId && keySecret) {
      if (!body.razorpayOrderId || !body.razorpayPaymentId || !body.razorpaySignature) {
        throw new BadRequestException(
          'Missing Razorpay payment confirmation fields (orderId, paymentId, signature)',
        );
      }
      const expected = createHmac('sha256', keySecret)
        .update(`${body.razorpayOrderId}|${body.razorpayPaymentId}`)
        .digest('hex');
      const a = Buffer.from(expected, 'utf8');
      const b = Buffer.from(body.razorpaySignature, 'utf8');
      if (a.length !== b.length || !timingSafeEqual(a, b)) {
        throw new BadRequestException('Invalid Razorpay payment signature');
      }
      gatewayRef = body.razorpayPaymentId;
    }

    const result = await this.prisma.$transaction(async (tx) => {
      await tx.payment.create({
        data: {
          bookingId: booking.id,
          renterId: user.sub,
          rentalAmount: booking.rentalSubtotal,
          commissionAmount: booking.platformCommission,
          depositAmount: booking.securityDeposit,
          paymentFee: booking.paymentFee,
          totalAmount: booking.totalPayable,
          method: body.method,
          status: PaymentStatus.DEPOSIT_HELD,
          depositStatus: DepositStatus.HELD,
          gatewayRef,
        },
      });
      const ownerPayoutUser = await tx.user.findUnique({
        where: { id: booking.ownerId },
        select: {
          payoutMethod: true,
          payoutUpiId: true,
          payoutAccountNumber: true,
          payoutIfsc: true,
        },
      });
      const bankAccountLabel =
        ownerPayoutUser?.payoutMethod === 'UPI' && ownerPayoutUser.payoutUpiId
          ? `UPI: ${ownerPayoutUser.payoutUpiId}`
          : ownerPayoutUser?.payoutMethod === 'BANK' && ownerPayoutUser.payoutAccountNumber
          ? `A/C ••••${ownerPayoutUser.payoutAccountNumber.slice(-4)} (${ownerPayoutUser.payoutIfsc || 'IFSC'})`
          : 'Not linked yet';

      await tx.payout.create({
        data: {
          ownerId: booking.ownerId,
          bookingId: booking.id,
          grossRental: booking.rentalSubtotal,
          commissionDeducted: booking.platformCommission,
          netPayout: booking.ownerEarnings,
          bankAccount: bankAccountLabel,
          status: PayoutStatus.PENDING,
        },
      });
      await tx.product.update({
        where: { id: booking.productId },
        data: { bookingCount: { increment: 1 } },
      });
      await tx.notification.create({
        data: {
          userId: booking.ownerId,
          title: 'Booking confirmed & paid',
          message: `Renter paid for ${booking.code}. Verify Handover OTP at pickup.`,
          type: NotificationType.PAYMENT,
          bookingId: booking.id,
        },
      });
      return tx.booking.update({
        where: { id },
        data: {
          status: BookingStatus.CONFIRMED,
          timeline: {
            create: {
              status: 'CONFIRMED',
              note: `Paid via ${body.method} (${gatewayRef}). Handover OTP active.`,
              actorId: user.sub,
            },
          },
        },
        include: { timeline: true, payment: true },
      });
    });

    await this.push.sendToUser(
      booking.ownerId,
      'Booking confirmed & paid!',
      `Renter paid for ${booking.code}. Ready for OTP handover.`,
      { type: 'BOOKING', bookingId: booking.id },
    );
    return result;
  }

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @Post('bookings/:id/handover')
  async confirmHandover(
    @CurrentUser() user: AuthPayload,
    @Param('id') id: string,
    @Body() body: VerifyOtpActionDto,
  ) {
    const booking = await this.prisma.booking.findUnique({ where: { id } });
    if (!booking || booking.ownerId !== user.sub) {
      throw new ForbiddenException('Only owner verifies handover');
    }
    if (booking.status !== BookingStatus.CONFIRMED) {
      throw new BadRequestException('Handover can only be verified on Confirmed bookings');
    }
    const settings = await this.prisma.platformSetting.findUnique({ where: { id: 1 } });
    if ((settings?.requireHandoverOtp ?? true) && booking.handoverOtp !== body.otp.trim()) {
      throw new BadRequestException('Invalid Handover OTP');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.notification.create({
        data: {
          userId: booking.renterId,
          title: 'Handover confirmed — rental started',
          message: `Booking ${booking.code} is now active. Enjoy your rental and keep Return OTP ready.`,
          type: NotificationType.BOOKING,
          bookingId: booking.id,
        },
      });
      return tx.booking.update({
        where: { id },
        data: {
          status: BookingStatus.ACTIVE,
          handoverPhotoUrl: body.photoUrl,
          handoverNotes: body.notes,
          timeline: {
            create: { status: 'ACTIVE', note: 'Handover verified via OTP', actorId: user.sub },
          },
        },
        include: { timeline: true },
      });
    });

    await this.push.sendToUser(
      booking.renterId,
      'Handover confirmed — rental started',
      `Booking ${booking.code} is now active. Enjoy your rental!`,
      { type: 'BOOKING', bookingId: booking.id },
    );
    return updated;
  }

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @Post('bookings/:id/return-initiate')
  async initiateReturn(@CurrentUser() user: AuthPayload, @Param('id') id: string) {
    const booking = await this.prisma.booking.findUnique({ where: { id } });
    if (!booking || booking.renterId !== user.sub) {
      throw new ForbiddenException('Only renter initiates return');
    }
    if (booking.status !== BookingStatus.ACTIVE) {
      throw new BadRequestException('Only active rentals can initiate return');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.notification.create({
        data: {
          userId: booking.ownerId,
          title: 'Return ready for inspection',
          message: `Renter initiated return for ${booking.code}. Verify Return OTP to complete.`,
          type: NotificationType.BOOKING,
          bookingId: booking.id,
        },
      });
      return tx.booking.update({
        where: { id },
        data: {
          status: BookingStatus.RETURN_PENDING,
          timeline: {
            create: { status: 'RETURN_PENDING', note: 'Renter initiated return', actorId: user.sub },
          },
        },
        include: { timeline: true },
      });
    });

    await this.push.sendToUser(
      booking.ownerId,
      'Return ready for inspection',
      `Renter initiated return for ${booking.code}. Verify Return OTP to complete.`,
      { type: 'BOOKING', bookingId: booking.id },
    );
    return updated;
  }

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @Post('bookings/:id/return-confirm')
  async confirmReturn(
    @CurrentUser() user: AuthPayload,
    @Param('id') id: string,
    @Body() body: VerifyOtpActionDto,
  ) {
    const booking = await this.prisma.booking.findUnique({ where: { id } });
    if (!booking || booking.ownerId !== user.sub) {
      throw new ForbiddenException('Only owner confirms return');
    }
    if (booking.status !== BookingStatus.RETURN_PENDING) {
      throw new BadRequestException('Booking must be in Return Pending state');
    }
    const settings = await this.prisma.platformSetting.findUnique({ where: { id: 1 } });
    if ((settings?.requireReturnOtp ?? true) && booking.returnOtp !== body.otp.trim()) {
      throw new BadRequestException('Invalid Return OTP');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      // Keep deposit HELD for manual inspection & Razorpay refund by Admin during early launch
      await tx.user.update({
        where: { id: booking.ownerId },
        data: { totalEarnings: { increment: booking.ownerEarnings } },
      });
      await tx.notification.create({
        data: {
          userId: booking.renterId,
          title: 'Rental completed — deposit refund queued',
          message: `Booking ${booking.code} is complete! Your ₹${booking.securityDeposit} security deposit is queued for review & refund by Usrexo.`,
          type: NotificationType.PAYMENT,
          bookingId: booking.id,
        },
      });
      await tx.notification.create({
        data: {
          userId: booking.ownerId,
          title: 'Rental completed — payout queued',
          message: `Return verified for ${booking.code}. ₹${booking.ownerEarnings} enters a 24h cooling window before settlement.`,
          type: NotificationType.PAYMENT,
          bookingId: booking.id,
        },
      });
      return tx.booking.update({
        where: { id },
        data: {
          status: BookingStatus.COMPLETED,
          returnPhotoUrl: body.photoUrl,
          returnNotes: body.notes,
          timeline: {
            create: {
              status: 'COMPLETED',
              note: 'Return verified via OTP. Security deposit queued for Admin refund review.',
              actorId: user.sub,
            },
          },
        },
        include: { timeline: true },
      });
    });

    await Promise.all([
      this.push.sendToUser(
        booking.renterId,
        'Rental completed — deposit refund queued',
        `Booking ${booking.code} is complete! Your ₹${booking.securityDeposit} deposit is queued for refund.`,
        { type: 'PAYMENT', bookingId: booking.id },
      ),
      this.push.sendToUser(
        booking.ownerId,
        'Rental completed — payout queued',
        `Return verified for ${booking.code}. ₹${booking.ownerEarnings} enters a 24h cooling window.`,
        { type: 'PAYMENT', bookingId: booking.id },
      ),
    ]);
    return updated;
  }

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @Post('bookings/:id/cancel')
  async cancelBooking(
    @CurrentUser() user: AuthPayload,
    @Param('id') id: string,
    @Body() body: CancelBookingDto,
  ) {
    const booking = await this.prisma.booking.findUnique({ where: { id } });
    if (!booking) throw new NotFoundException('Booking not found');
    if (booking.renterId !== user.sub && booking.ownerId !== user.sub) {
      throw new ForbiddenException('Not authorized to cancel this booking');
    }
    const cancellable: BookingStatus[] = [
      BookingStatus.PENDING,
      BookingStatus.ACCEPTED,
      BookingStatus.PAYMENT_PENDING,
      BookingStatus.CONFIRMED,
    ];
    if (!cancellable.includes(booking.status)) {
      throw new BadRequestException('Active or completed bookings cannot be cancelled directly');
    }

    const actor = await this.prisma.user.findUnique({ where: { id: user.sub }, select: { name: true } });
    const settings = await this.prisma.platformSetting.findUnique({ where: { id: 1 } });
    const hoursUntilStart = (booking.startDate.getTime() - Date.now()) / 3600000;
    const isFreeCancel = hoursUntilStart >= (settings?.freeCancellationHours ?? 24);

    const notifyTarget = user.sub === booking.renterId ? booking.ownerId : booking.renterId;
    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.payment.updateMany({
        where: { bookingId: id },
        data: {
          status: isFreeCancel ? PaymentStatus.REFUNDED : PaymentStatus.PARTIAL_REFUND,
          depositStatus: DepositStatus.REFUNDED,
        },
      });
      await tx.payout.updateMany({
        where: { bookingId: id },
        data: { status: PayoutStatus.ON_HOLD },
      });
      await tx.notification.create({
        data: {
          userId: notifyTarget,
          title: 'Booking cancelled',
          message: `${booking.code} was cancelled: ${body.reason}`,
          type: NotificationType.BOOKING,
          bookingId: booking.id,
        },
      });
      return tx.booking.update({
        where: { id },
        data: {
          status: BookingStatus.CANCELLED,
          cancelledBy: actor?.name ?? user.sub,
          cancellationReason: body.reason,
          timeline: {
            create: {
              status: 'CANCELLED',
              note: `Cancelled (${isFreeCancel ? 'free cancellation window' : 'late cancellation policy'}): ${body.reason}`,
              actorId: user.sub,
            },
          },
        },
        include: { timeline: true },
      });
    });

    await this.push.sendToUser(
      notifyTarget,
      'Booking cancelled',
      `${booking.code} was cancelled: ${body.reason}`,
      { type: 'BOOKING', bookingId: booking.id },
    );
    return updated;
  }

  // ---- CHAT ----

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @Get('conversations')
  async getConversations(@CurrentUser() user: AuthPayload) {
    const conversations = await this.prisma.conversation.findMany({
      where: { OR: [{ renterId: user.sub }, { ownerId: user.sub }] },
      include: {
        product: { select: { id: true, name: true, images: { take: 1, orderBy: { sortOrder: 'asc' } } } },
        renter: { select: { id: true, name: true, avatarUrl: true } },
        owner: { select: { id: true, name: true, avatarUrl: true } },
        messages: { orderBy: { createdAt: 'desc' }, take: 1 },
      },
      orderBy: { lastMessageAt: 'desc' },
    });
    if (conversations.length === 0) return [];

    const unreadGroups = await this.prisma.message.groupBy({
      by: ['conversationId'],
      where: {
        conversationId: { in: conversations.map((c) => c.id) },
        senderId: { not: user.sub },
        read: false,
      },
      _count: { _all: true },
    });
    const unreadMap = new Map(unreadGroups.map((g) => [g.conversationId, g._count._all]));
    return conversations.map((c) => ({ ...c, unreadCount: unreadMap.get(c.id) ?? 0 }));
  }

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @Post('conversations')
  async getOrCreateConversation(
    @CurrentUser() user: AuthPayload,
    @Body() body: CreateConversationDto,
  ) {
    let productId = body.productId;
    let ownerId = body.ownerId;
    let renterId = user.sub;
    const bookingId = body.bookingId;

    if (bookingId) {
      const booking = await this.prisma.booking.findUnique({
        where: { id: bookingId },
        select: { id: true, productId: true, ownerId: true, renterId: true },
      });
      if (!booking) throw new NotFoundException('Booking not found');
      if (booking.ownerId !== user.sub && booking.renterId !== user.sub) {
        throw new ForbiddenException('Not a participant in this booking');
      }
      // Always derive true participants from the booking so owners never open a self-chat
      productId = booking.productId;
      ownerId = booking.ownerId;
      renterId = booking.renterId;
    }

    if (ownerId === renterId) {
      throw new BadRequestException('You cannot start a conversation with yourself');
    }

    const existing = await this.prisma.conversation.findFirst({
      where: {
        productId,
        OR: [
          { renterId, ownerId },
          { renterId: ownerId, ownerId: renterId },
        ],
      },
    });
    if (existing) {
      if (bookingId && !existing.bookingId) {
        return this.prisma.conversation.update({
          where: { id: existing.id },
          data: { bookingId },
        });
      }
      return existing;
    }

    return this.prisma.conversation.create({
      data: {
        productId,
        ownerId,
        renterId,
        bookingId,
      },
    });
  }

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @Get('conversations/:id/messages')
  async getMessages(@CurrentUser() user: AuthPayload, @Param('id') id: string) {
    const conv = await this.prisma.conversation.findUnique({ where: { id } });
    if (!conv || (conv.renterId !== user.sub && conv.ownerId !== user.sub)) {
      throw new ForbiddenException('Not a participant in this conversation');
    }
    await this.prisma.message.updateMany({
      where: { conversationId: id, senderId: { not: user.sub }, read: false },
      data: { read: true },
    });
    return this.prisma.message.findMany({
      where: { conversationId: id },
      orderBy: { createdAt: 'asc' },
    });
  }

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @Post('conversations/:id/messages')
  async sendMessage(
    @CurrentUser() user: AuthPayload,
    @Param('id') id: string,
    @Body() body: SendMessageDto,
  ) {
    const conv = await this.prisma.conversation.findUnique({
      where: { id },
      include: { product: { select: { name: true } } },
    });
    if (!conv || (conv.renterId !== user.sub && conv.ownerId !== user.sub)) {
      throw new ForbiddenException('Not a participant in this conversation');
    }
    const msg = await this.prisma.message.create({
      data: { conversationId: id, senderId: user.sub, text: body.text.trim() },
    });
    await this.prisma.conversation.update({ where: { id }, data: { lastMessageAt: new Date() } });

    this.chatGateway.emitNewMessage(id, msg);
    const recipientId = conv.renterId === user.sub ? conv.ownerId : conv.renterId;
    await this.push.sendToUser(
      recipientId,
      conv.product?.name || 'New message on Usrexo',
      msg.text.length > 100 ? `${msg.text.slice(0, 97)}...` : msg.text,
      { type: 'CHAT', conversationId: id },
    );
    return msg;
  }

  // ---- NOTIFICATIONS ----

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @Get('notifications')
  getNotifications(@CurrentUser() user: AuthPayload) {
    return this.prisma.notification.findMany({
      where: { userId: user.sub },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  }

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @Patch('notifications/read-all')
  markAllRead(@CurrentUser() user: AuthPayload) {
    return this.prisma.notification.updateMany({
      where: { userId: user.sub, read: false },
      data: { read: true },
    });
  }

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @Patch('notifications/:id/read')
  markNotificationRead(@CurrentUser() user: AuthPayload, @Param('id') id: string) {
    return this.prisma.notification.updateMany({
      where: { id, userId: user.sub },
      data: { read: true },
    });
  }

  // ---- PAYMENTS, EARNINGS, REVIEWS, REPORTS ----

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @Get('payments')
  getMyPayments(@CurrentUser() user: AuthPayload) {
    // Strictly renter payments (owner income lives in GET /owner/earnings)
    return this.prisma.payment.findMany({
      where: { renterId: user.sub },
      include: { booking: { select: { code: true, product: { select: { name: true } } } } },
      orderBy: { createdAt: 'desc' },
    });
  }

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @Get('owner/earnings')
  getOwnerEarnings(@CurrentUser() user: AuthPayload) {
    return this.prisma.payout.findMany({
      where: { ownerId: user.sub },
      include: { booking: { select: { code: true, product: { select: { name: true } } } } },
      orderBy: { createdAt: 'desc' },
    });
  }

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @Get('reviews/me')
  getMyReviews(@CurrentUser() user: AuthPayload) {
    return this.prisma.review.findMany({
      where: { OR: [{ reviewerId: user.sub }, { targetUserId: user.sub }] },
      include: {
        product: {
          select: {
            id: true,
            name: true,
            images: { select: { url: true }, orderBy: { sortOrder: 'asc' }, take: 1 },
          },
        },
        reviewer: { select: { id: true, name: true } },
        targetUser: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @Post('reviews')
  async createReview(@CurrentUser() user: AuthPayload, @Body() body: CreateReviewDto) {
    const booking = await this.prisma.booking.findUnique({ where: { id: body.bookingId } });
    if (!booking || booking.renterId !== user.sub) {
      throw new ForbiddenException('Only the renter can review this booking');
    }
    if (booking.status !== BookingStatus.COMPLETED) {
      throw new BadRequestException('Only completed bookings can be reviewed');
    }

    return this.prisma.$transaction(async (tx) => {
      const review = await tx.review.create({
        data: {
          bookingId: booking.id,
          productId: booking.productId,
          reviewerId: user.sub,
          targetUserId: booking.ownerId,
          rating: body.rating,
          comment: body.comment.trim(),
        },
      });
      const prodAgg = await tx.review.aggregate({
        where: { productId: booking.productId },
        _avg: { rating: true },
        _count: { rating: true },
      });
      await tx.product.update({
        where: { id: booking.productId },
        data: {
          rating: Number((prodAgg._avg.rating ?? 5).toFixed(1)),
          reviewCount: prodAgg._count.rating,
        },
      });
      const userAgg = await tx.review.aggregate({
        where: { targetUserId: booking.ownerId },
        _avg: { rating: true },
        _count: { rating: true },
      });
      await tx.user.update({
        where: { id: booking.ownerId },
        data: {
          rating: Number((userAgg._avg.rating ?? 5).toFixed(1)),
          reviewCount: userAgg._count.rating,
        },
      });
      return review;
    });
  }

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @ApiOperation({ summary: 'List support tickets & disputes filed by current user' })
  @Get('reports/me')
  listMyReports(@CurrentUser() user: AuthPayload) {
    return this.prisma.reportDispute.findMany({
      where: { reporterId: user.sub },
      select: {
        id: true,
        code: true,
        targetType: true,
        targetLabel: true,
        reason: true,
        description: true,
        status: true,
        resolutionNote: true,
        createdAt: true,
        updatedAt: true,
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  @ApiBearerAuth()
  @UseGuards(AppAuthGuard)
  @Post('reports')
  async createReport(@CurrentUser() user: AuthPayload, @Body() body: CreateReportDto) {
    const code = 'DSP-' + Math.floor(400 + Math.random() * 599);

    return this.prisma.$transaction(async (tx) => {
      const report = await tx.reportDispute.create({
        data: {
          code,
          reporterId: user.sub,
          targetType: body.targetType,
          targetId: body.targetId,
          targetLabel: body.targetLabel,
          reason: body.reason,
          description: body.description,
          priority: body.priority,
        },
      });

      if (body.targetType === ReportTargetType.BOOKING) {
        const booking = await tx.booking.findUnique({ where: { id: body.targetId } });
        if (booking) {
          await tx.booking.update({
            where: { id: booking.id },
            data: {
              status: BookingStatus.DISPUTED,
              timeline: {
                create: {
                  status: 'DISPUTED',
                  note: `Dispute ${code} filed: ${body.reason}`,
                  actorId: user.sub,
                },
              },
            },
          });
          await tx.payout.updateMany({
            where: { bookingId: booking.id },
            data: { status: PayoutStatus.ON_HOLD },
          });
        }
      }

      return report;
    });
  }
}
