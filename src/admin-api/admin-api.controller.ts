import { BadRequestException, Body, Controller, Delete, Get, NotFoundException, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  BannerPlacement,
  BookingStatus,
  DepositStatus,
  KycStatus,
  ListingStatus,
  NotificationType,
  PaymentStatus,
  PayoutStatus,
  ReportStatus,
  ReportTargetType,
  UserRole,
  UserStatus,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { PushNotificationService } from '../notifications/push.service';
import { AdminAuthGuard, AuthPayload, CurrentUser, RequirePermission } from '../common/guards';
import { paginateResult, parsePagination } from '../common/pagination';

@ApiTags('Admin API')
@ApiBearerAuth()
@UseGuards(AdminAuthGuard)
@Controller('api/v1/admin')
export class AdminApiController {
  constructor(
    private prisma: PrismaService,
    private push: PushNotificationService,
  ) {}

  private log(adminId: string, action: string, entityType: string, entityId?: string, details?: string) {
    return this.prisma.adminAuditLog.create({ data: { adminId, action, entityType, entityId, details } });
  }

  @RequirePermission('dashboard')
  @Get('dashboard')
  async getDashboard() {
    const [
      totalUsers,
      activeOwners,
      totalProducts,
      pendingProducts,
      totalBookings,
      openReports,
      pendingPayouts,
      heldDepositsCount,
      commissionAgg,
      heldDepositsAgg,
    ] = await Promise.all([
      this.prisma.user.count({ where: { role: UserRole.USER } }),
      this.prisma.user.count({ where: { role: UserRole.USER, isOwnerEnabled: true } }),
      this.prisma.product.count(),
      this.prisma.product.count({ where: { status: ListingStatus.PENDING_APPROVAL } }),
      this.prisma.booking.count(),
      this.prisma.reportDispute.count({
        where: { status: { in: [ReportStatus.OPEN, ReportStatus.UNDER_REVIEW] } },
      }),
      this.prisma.payout.count({
        where: { status: { in: [PayoutStatus.PENDING, PayoutStatus.PROCESSING] } },
      }),
      this.prisma.payment.count({
        where: { depositStatus: DepositStatus.HELD },
      }),
      this.prisma.payment.aggregate({ _sum: { commissionAmount: true } }),
      this.prisma.payment.aggregate({
        where: { depositStatus: DepositStatus.HELD },
        _sum: { depositAmount: true },
      }),
    ]);
    return {
      totalUsers,
      activeOwners,
      totalProducts,
      pendingProducts,
      totalBookings,
      openReports,
      pendingPayouts,
      heldDepositsCount,
      platformRevenue: commissionAgg._sum.commissionAmount ?? 0,
      depositsHeld: heldDepositsAgg._sum.depositAmount ?? 0,
    };
  }

  @RequirePermission('users')
  @Get('users')
  async getUsers(@Query('q') q?: string, @Query('page') page?: string, @Query('limit') limit?: string) {
    const where: any = {
      role: UserRole.USER,
      ...(q
        ? {
            OR: [
              { name: { contains: q, mode: 'insensitive' } },
              { phone: { contains: q } },
              { email: { contains: q, mode: 'insensitive' } },
            ],
          }
        : {}),
    };
    const p = parsePagination(page, limit);
    const [items, total] = await Promise.all([
      this.prisma.user.findMany({
        where,
        select: {
          id: true,
          name: true,
          phone: true,
          email: true,
          location: true,
          kycStatus: true,
          status: true,
          isOwnerEnabled: true,
          rating: true,
          reviewCount: true,
          totalEarnings: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'desc' },
        skip: p.skip,
        take: p.limit,
      }),
      this.prisma.user.count({ where }),
    ]);
    return page ? paginateResult(items, total, p) : items;
  }

  @RequirePermission('users')
  @Patch('users/:id')
  async updateUser(
    @CurrentUser() admin: AuthPayload,
    @Param('id') id: string,
    @Body() body: { status?: UserStatus; kycStatus?: KycStatus },
  ) {
    const updated = await this.prisma.user.update({ where: { id }, data: body });
    await this.log(admin.sub, 'UPDATE_USER', 'User', id, JSON.stringify(body));
    return updated;
  }

  @RequirePermission('products')
  @Get('products')
  async getProducts(
    @Query('status') status?: ListingStatus,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    const where = status ? { status } : undefined;
    const p = parsePagination(page, limit);
    const [items, total] = await Promise.all([
      this.prisma.product.findMany({
        where,
        include: { images: true, category: true, owner: { select: { id: true, name: true } } },
        orderBy: { createdAt: 'desc' },
        skip: p.skip,
        take: p.limit,
      }),
      this.prisma.product.count({ where }),
    ]);
    return page ? paginateResult(items, total, p) : items;
  }

  @RequirePermission('products')
  @Patch('products/:id')
  async moderateProduct(
    @CurrentUser() admin: AuthPayload,
    @Param('id') id: string,
    @Body() body: { status?: ListingStatus; rejectionReason?: string; featured?: boolean },
  ) {
    const updated = await this.prisma.product.update({ where: { id }, data: body });
    await this.log(admin.sub, 'MODERATE_PRODUCT', 'Product', id, JSON.stringify(body));

    if (body.status === ListingStatus.APPROVED || body.status === ListingStatus.REJECTED || body.status === ListingStatus.SUSPENDED) {
      const title =
        body.status === ListingStatus.APPROVED
          ? 'Listing approved & live!'
          : body.status === ListingStatus.REJECTED
          ? 'Listing needs updates'
          : 'Listing suspended';
      const message =
        body.status === ListingStatus.APPROVED
          ? `"${updated.name}" is now live and visible to renters.`
          : body.status === ListingStatus.REJECTED
          ? `"${updated.name}" was rejected: ${body.rejectionReason || 'Please update details and resubmit.'}`
          : `"${updated.name}" was suspended by Admin.`;

      await this.prisma.notification.create({
        data: {
          userId: updated.ownerId,
          title,
          message,
          type: NotificationType.SYSTEM,
        },
      });
      await this.push.sendToUser(updated.ownerId, title, message, {
        type: 'LISTING',
        productId: updated.id,
        screen: body.status === ListingStatus.APPROVED ? 'product' : 'my_items',
      });
    }
    return updated;
  }

  @RequirePermission('categories')
  @Get('categories')
  getCategories() {
    return this.prisma.category.findMany({
      include: { _count: { select: { products: true } } },
      orderBy: { createdAt: 'asc' },
    });
  }

  @RequirePermission('categories')
  @Post('categories')
  async createCategory(
    @CurrentUser() admin: AuthPayload,
    @Body()
    body: {
      name: string;
      slug: string;
      description: string;
      icon?: string;
      active?: boolean;
      requiresVerification?: boolean;
      launchNote?: string;
    },
  ) {
    const created = await this.prisma.category.create({ data: body });
    await this.log(admin.sub, 'CREATE_CATEGORY', 'Category', created.id, created.name);
    return created;
  }

  @RequirePermission('categories')
  @Patch('categories/:id')
  updateCategory(
    @Param('id') id: string,
    @Body() body: { active?: boolean; launchNote?: string; name?: string },
  ) {
    return this.prisma.category.update({ where: { id }, data: body });
  }

  @RequirePermission('bookings')
  @Get('bookings')
  async getBookings(
    @Query('status') status?: BookingStatus,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    const where = status ? { status } : undefined;
    const p = parsePagination(page, limit);
    const [items, total] = await Promise.all([
      this.prisma.booking.findMany({
        where,
        include: {
          product: { select: { id: true, name: true } },
          renter: { select: { id: true, name: true } },
          owner: { select: { id: true, name: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip: p.skip,
        take: p.limit,
      }),
      this.prisma.booking.count({ where }),
    ]);
    return page ? paginateResult(items, total, p) : items;
  }

  @RequirePermission('bookings')
  @Patch('bookings/:id/status')
  async overrideBookingStatus(
    @CurrentUser() admin: AuthPayload,
    @Param('id') id: string,
    @Body() body: { status: BookingStatus; note?: string },
  ) {
    const updated = await this.prisma.booking.update({
      where: { id },
      data: {
        status: body.status,
        timeline: {
          create: {
            status: body.status,
            note: `[Admin] ${body.note || 'Status override'}`,
            actorId: admin.sub,
          },
        },
      },
    });
    await this.log(admin.sub, 'OVERRIDE_BOOKING', 'Booking', id, body.status);
    return updated;
  }

  @RequirePermission('payments')
  @Get('payments')
  getPayments() {
    return this.prisma.payment.findMany({
      include: { booking: { select: { code: true } }, renter: { select: { id: true, name: true } } },
      orderBy: { createdAt: 'desc' },
    });
  }

  @RequirePermission('payments')
  @Patch('payments/:id')
  async updatePayment(
    @CurrentUser() admin: AuthPayload,
    @Param('id') id: string,
    @Body() body: { status: PaymentStatus; depositStatus: DepositStatus },
  ) {
    const existing = await this.prisma.payment.findUnique({
      where: { id },
      include: { booking: { select: { id: true, code: true } } },
    });
    if (!existing) throw new NotFoundException('Payment not found');

    let razorpayRefundId: string | null = null;
    const isRefundAction =
      existing.depositStatus === DepositStatus.HELD &&
      (body.status === PaymentStatus.DEPOSIT_REFUNDED || body.status === PaymentStatus.REFUNDED);

    const keyId = process.env.RAZORPAY_KEY_ID?.trim() || '';
    const keySecret = process.env.RAZORPAY_KEY_SECRET?.trim() || '';

    if (isRefundAction && existing.gatewayRef.startsWith('pay_') && keyId && keySecret) {
      const refundAmountInr =
        body.status === PaymentStatus.REFUNDED ? existing.totalAmount : existing.depositAmount;
      if (refundAmountInr > 0) {
        const authHeader = 'Basic ' + Buffer.from(`${keyId}:${keySecret}`).toString('base64');
        const rzRes = await fetch(
          `https://api.razorpay.com/v1/payments/${encodeURIComponent(existing.gatewayRef)}/refund`,
          {
            method: 'POST',
            headers: {
              Authorization: authHeader,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              amount: Math.round(refundAmountInr * 100),
              notes: {
                bookingCode: existing.booking?.code || '',
                reason:
                  body.status === PaymentStatus.REFUNDED
                    ? 'Full refund by Usrexo Admin'
                    : 'Security deposit refund by Usrexo Admin',
              },
            }),
          },
        );
        const rzData: any = await rzRes.json().catch(() => ({}));
        if (!rzRes.ok) {
          throw new BadRequestException(
            rzData?.error?.description || `Razorpay refund failed (${rzRes.status})`,
          );
        }
        razorpayRefundId = rzData?.id ? String(rzData.id) : null;
      }
    }

    const updated = await this.prisma.payment.update({ where: { id }, data: body });
    await this.log(
      admin.sub,
      'UPDATE_PAYMENT',
      'Payment',
      id,
      JSON.stringify({ ...body, razorpayRefundId }),
    );

    if (isRefundAction) {
      const refundedAmt =
        body.status === PaymentStatus.REFUNDED ? existing.totalAmount : existing.depositAmount;
      const code = existing.booking?.code || '';
      const title =
        body.status === PaymentStatus.REFUNDED ? 'Full refund initiated!' : 'Security deposit refunded!';
      const message = `₹${refundedAmt} for ${code} has been refunded to your original payment method${
        razorpayRefundId ? ` (Ref: ${razorpayRefundId})` : ''
      }.`;
      await this.prisma.notification.create({
        data: {
          userId: existing.renterId,
          title,
          message,
          type: NotificationType.PAYMENT,
          bookingId: existing.bookingId,
        },
      });
      await this.push.sendToUser(existing.renterId, title, message, {
        type: 'PAYMENT',
        bookingId: existing.bookingId,
      });
    }

    return { ...updated, razorpayRefundId };
  }

  @RequirePermission('payouts')
  @Get('payouts')
  getPayouts() {
    return this.prisma.payout.findMany({
      include: {
        owner: {
          select: {
            id: true,
            name: true,
            phone: true,
            payoutMethod: true,
            payoutUpiId: true,
            payoutAccountName: true,
            payoutAccountNumber: true,
            payoutIfsc: true,
          },
        },
        booking: { select: { code: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  @RequirePermission('payouts')
  @Patch('payouts/:id')
  async updatePayout(
    @CurrentUser() admin: AuthPayload,
    @Param('id') id: string,
    @Body() body: { status: PayoutStatus; utrRef?: string },
  ) {
    const existing = await this.prisma.payout.findUnique({
      where: { id },
      include: {
        owner: {
          select: {
            payoutMethod: true,
            payoutUpiId: true,
            payoutAccountNumber: true,
          },
        },
      },
    });
    if (!existing) throw new NotFoundException('Payout not found');

    if (body.status === PayoutStatus.PAID) {
      const hasUpi = existing.owner?.payoutMethod === 'UPI' && Boolean(existing.owner?.payoutUpiId?.trim());
      const hasBank =
        existing.owner?.payoutMethod === 'BANK' && Boolean(existing.owner?.payoutAccountNumber?.trim());
      if (!hasUpi && !hasBank) {
        throw new BadRequestException(
          'Owner has not linked a UPI ID or Bank Account yet. Ask the owner to add payout details before marking PAID.',
        );
      }
    }

    const cleanedUtr = typeof body.utrRef === 'string' ? body.utrRef.trim().slice(0, 80) : '';
    const updated = await this.prisma.payout.update({
      where: { id },
      data: {
        status: body.status,
        ...(body.status === PayoutStatus.PAID ? { processedAt: new Date() } : {}),
        ...(cleanedUtr ? { utrRef: cleanedUtr } : {}),
      },
      include: { booking: { select: { code: true } } },
    });
    await this.log(
      admin.sub,
      'UPDATE_PAYOUT',
      'Payout',
      id,
      cleanedUtr ? `${body.status} (UTR: ${cleanedUtr})` : body.status,
    );

    if (body.status === PayoutStatus.PAID || body.status === PayoutStatus.ON_HOLD) {
      const code = updated.booking?.code || '';
      const title = body.status === PayoutStatus.PAID ? 'Payout sent!' : 'Payout placed on hold';
      const utrNote = updated.utrRef ? ` (UTR: ${updated.utrRef})` : '';
      const message =
        body.status === PayoutStatus.PAID
          ? `Your payout of ₹${updated.netPayout} for ${code} has been marked PAID${utrNote}.`
          : `Your payout of ₹${updated.netPayout} for ${code} is temporarily on hold pending review.`;
      await this.prisma.notification.create({
        data: {
          userId: updated.ownerId,
          title,
          message,
          type: NotificationType.PAYMENT,
          bookingId: updated.bookingId,
        },
      });
      await this.push.sendToUser(updated.ownerId, title, message, {
        type: 'PAYMENT',
        bookingId: updated.bookingId,
        screen: 'earnings',
      });
    }
    return updated;
  }

  @RequirePermission('reports')
  @Get('reports')
  getReports() {
    return this.prisma.reportDispute.findMany({
      include: { reporter: { select: { id: true, name: true } } },
      orderBy: { createdAt: 'desc' },
    });
  }

  @RequirePermission('reports')
  @Patch('reports/:id')
  async resolveReport(
    @CurrentUser() admin: AuthPayload,
    @Param('id') id: string,
    @Body() body: { status: ReportStatus; resolutionNote?: string; refundAction?: string },
  ) {
    const updated = await this.prisma.$transaction(async (tx) => {
      const saved = await tx.reportDispute.update({ where: { id }, data: body });

      if (saved.targetType === ReportTargetType.BOOKING && body.status === ReportStatus.RESOLVED) {
        await tx.booking.updateMany({
          where: { id: saved.targetId },
          data: { status: BookingStatus.COMPLETED },
        });
        await tx.bookingEvent.create({
          data: {
            bookingId: saved.targetId,
            status: 'COMPLETED',
            note: `[Admin Resolved ${saved.code}] ${body.resolutionNote || 'Resolved'} (${body.refundAction || 'None'})`,
            actorId: admin.sub,
          },
        });
        if (body.refundAction === 'Full Refund') {
          await tx.payment.updateMany({
            where: { bookingId: saved.targetId },
            data: { status: PaymentStatus.REFUNDED, depositStatus: DepositStatus.REFUNDED },
          });
        } else if (body.refundAction === 'Partial Deposit Deduction') {
          await tx.payment.updateMany({
            where: { bookingId: saved.targetId },
            data: { status: PaymentStatus.PARTIAL_REFUND, depositStatus: DepositStatus.DEDUCTED },
          });
        } else if (body.refundAction === 'Release Payout') {
          await tx.payout.updateMany({
            where: { bookingId: saved.targetId },
            data: { status: PayoutStatus.PROCESSING },
          });
        }
      }

      await tx.adminAuditLog.create({
        data: {
          adminId: admin.sub,
          action: 'RESOLVE_REPORT',
          entityType: 'ReportDispute',
          entityId: id,
          details: JSON.stringify(body),
        },
      });
      return saved;
    });

    if (body.status === ReportStatus.RESOLVED || body.status === ReportStatus.DISMISSED) {
      const title =
        body.status === ReportStatus.RESOLVED
          ? `Support ticket ${updated.code} resolved`
          : `Support ticket ${updated.code} closed`;
      const message = body.resolutionNote?.trim() || 'Open Help & Support → My Tickets to view details.';
      await this.prisma.notification.create({
        data: {
          userId: updated.reporterId,
          title,
          message,
          type: NotificationType.SYSTEM,
          bookingId: updated.targetType === ReportTargetType.BOOKING ? updated.targetId : undefined,
        },
      });
      await this.push.sendToUser(updated.reporterId, title, message, {
        type: updated.targetType === ReportTargetType.BOOKING ? 'BOOKING' : 'SYSTEM',
        ...(updated.targetType === ReportTargetType.BOOKING
          ? { bookingId: updated.targetId }
          : { screen: 'support' }),
      });
    }
    return updated;
  }

  @RequirePermission('reviews')
  @Get('reviews')
  getReviews() {
    return this.prisma.review.findMany({
      include: { product: { select: { name: true } }, reviewer: { select: { name: true } } },
      orderBy: { createdAt: 'desc' },
    });
  }

  @RequirePermission('reviews')
  @Patch('reviews/:id')
  updateReviewFlag(@Param('id') id: string, @Body() body: { flagged: boolean }) {
    return this.prisma.review.update({ where: { id }, data: { flagged: body.flagged } });
  }

  @RequirePermission('reviews')
  @Delete('reviews/:id')
  async deleteReview(@CurrentUser() admin: AuthPayload, @Param('id') id: string) {
    return this.prisma.$transaction(async (tx) => {
      const deleted = await tx.review.delete({ where: { id } });
      const agg = await tx.review.aggregate({
        where: { productId: deleted.productId },
        _avg: { rating: true },
        _count: { rating: true },
      });
      await tx.product.update({
        where: { id: deleted.productId },
        data: {
          rating: Number((agg._avg.rating ?? 5).toFixed(1)),
          reviewCount: agg._count.rating,
        },
      });
      await tx.adminAuditLog.create({
        data: { adminId: admin.sub, action: 'DELETE_REVIEW', entityType: 'Review', entityId: id },
      });
      return { deleted: true, id };
    });
  }

  @RequirePermission('banners')
  @Get('banners')
  getBanners() {
    return this.prisma.banner.findMany({ orderBy: { createdAt: 'desc' } });
  }

  @RequirePermission('banners')
  @Post('banners')
  createBanner(
    @Body()
    body: {
      title: string;
      subtitle: string;
      ctaLabel: string;
      placement?: BannerPlacement;
      imageUrl?: string;
      active?: boolean;
    },
  ) {
    return this.prisma.banner.create({ data: body });
  }

  @RequirePermission('banners')
  @Patch('banners/:id')
  updateBanner(@Param('id') id: string, @Body() body: { active?: boolean; title?: string }) {
    return this.prisma.banner.update({ where: { id }, data: body });
  }

  @RequirePermission('banners')
  @Delete('banners/:id')
  deleteBanner(@Param('id') id: string) {
    return this.prisma.banner.delete({ where: { id } });
  }

  @RequirePermission('settings')
  @Get('settings')
  getSettings() {
    return this.prisma.platformSetting.findUnique({ where: { id: 1 } });
  }

  @RequirePermission('settings')
  @Patch('settings')
  async updateSettings(@CurrentUser() admin: AuthPayload, @Body() body: Record<string, any>) {
    const updated = await this.prisma.platformSetting.update({ where: { id: 1 }, data: body });
    await this.log(admin.sub, 'UPDATE_SETTINGS', 'PlatformSetting', '1', JSON.stringify(body));
    return updated;
  }

  @RequirePermission('admins')
  @Get('admins')
  getAdmins() {
    return this.prisma.user.findMany({
      where: { role: { in: [UserRole.ADMIN, UserRole.SUPER_ADMIN] } },
      select: { id: true, name: true, email: true, role: true, adminPermissions: true, status: true },
    });
  }

  @RequirePermission('admins')
  @Patch('admins/:id/permissions')
  async updateAdminPerms(
    @CurrentUser() admin: AuthPayload,
    @Param('id') id: string,
    @Body() body: { permissions: string[] },
  ) {
    const updated = await this.prisma.user.update({
      where: { id },
      data: { adminPermissions: body.permissions },
    });
    await this.log(admin.sub, 'UPDATE_ADMIN_PERMS', 'User', id, JSON.stringify(body.permissions));
    return updated;
  }

  @RequirePermission('admins')
  @Get('audit-logs')
  getAuditLogs(@Query('limit') limit?: string) {
    return this.prisma.adminAuditLog.findMany({
      include: { admin: { select: { id: true, name: true, email: true } } },
      orderBy: { createdAt: 'desc' },
      take: Math.min(200, Math.max(10, Number(limit) || 50)),
    });
  }
}
