import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { BookingStatus, NotificationType, PayoutStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { PushNotificationService } from '../notifications/push.service';

/**
 * Lightweight background scheduler for booking lifecycle hygiene.
 * Runs every 15 minutes in-process (swap to BullMQ/Redis for multi-instance scale).
 */
@Injectable()
export class BookingJobsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BookingJobsService.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private prisma: PrismaService,
    private push: PushNotificationService,
  ) {}

  onModuleInit() {
    if (process.env.NODE_ENV === 'test' || process.env.DISABLE_CRON === 'true') return;
    this.timer = setInterval(() => {
      this.runAll().catch((err) => this.logger.error('Booking job cycle failed', err?.stack));
    }, 15 * 60 * 1000);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async runAll() {
    const expiredPending = await this.expireStalePendingRequests();
    const expiredUnpaid = await this.expireUnpaidAcceptedBookings();
    const reminded = await this.sendReturnReminders();
    const queuedPayouts = await this.queueCompletedPayouts();
    return { expiredPending, expiredUnpaid, reminded, queuedPayouts };
  }

  /** Auto-cancel PENDING booking requests past respondBy (12h) */
  async expireStalePendingRequests(now = new Date()): Promise<number> {
    const stale = await this.prisma.booking.findMany({
      where: { status: BookingStatus.PENDING, respondBy: { lt: now } },
      select: { id: true, code: true, renterId: true },
    });

    for (const b of stale) {
      await this.prisma.$transaction([
        this.prisma.booking.update({
          where: { id: b.id },
          data: {
            status: BookingStatus.CANCELLED,
            cancelledBy: 'System',
            cancellationReason: 'Owner did not respond within 12 hours',
            timeline: {
              create: { status: 'CANCELLED', note: 'Auto-expired: owner response timeout (12h)' },
            },
          },
        }),
        this.prisma.notification.create({
          data: {
            userId: b.renterId,
            title: 'Booking request expired',
            message: `Owner did not respond to ${b.code} within 12 hours. Dates are free to re-book elsewhere.`,
            type: NotificationType.BOOKING,
            bookingId: b.id,
          },
        }),
      ]);
      await this.push.sendToUser(
        b.renterId,
        'Booking request expired',
        `Owner did not respond to ${b.code} within 12 hours. Dates are free to re-book elsewhere.`,
        { type: 'BOOKING', bookingId: b.id },
      );
    }
    return stale.length;
  }

  /** Auto-expire PAYMENT_PENDING bookings past paymentDueBy (24h) to release dates */
  async expireUnpaidAcceptedBookings(now = new Date()): Promise<number> {
    const unpaid = await this.prisma.booking.findMany({
      where: { status: BookingStatus.PAYMENT_PENDING, paymentDueBy: { lt: now } },
      select: { id: true, code: true, renterId: true, ownerId: true },
    });

    for (const b of unpaid) {
      await this.prisma.$transaction([
        this.prisma.booking.update({
          where: { id: b.id },
          data: {
            status: BookingStatus.CANCELLED,
            cancelledBy: 'System',
            cancellationReason: 'Payment not completed within 24 hours',
            timeline: {
              create: { status: 'CANCELLED', note: 'Auto-expired: payment window elapsed (24h)' },
            },
          },
        }),
        this.prisma.notification.create({
          data: {
            userId: b.ownerId,
            title: 'Dates unlocked',
            message: `Booking ${b.code} expired unpaid after 24 hours. Your calendar dates are open again.`,
            type: NotificationType.BOOKING,
            bookingId: b.id,
          },
        }),
      ]);
      await this.push.sendToUser(
        b.ownerId,
        'Dates unlocked',
        `Booking ${b.code} expired unpaid after 24 hours. Your calendar dates are open again.`,
        { type: 'BOOKING', bookingId: b.id },
      );
    }
    return unpaid.length;
  }

  /** Notify renters on ACTIVE bookings ending within the next 3 hours */
  async sendReturnReminders(now = new Date()): Promise<number> {
    const soon = new Date(now.getTime() + 3 * 3600 * 1000);
    const active = await this.prisma.booking.findMany({
      where: { status: BookingStatus.ACTIVE, endDate: { gte: now, lte: soon } },
      select: { id: true, code: true, renterId: true },
    });

    for (const b of active) {
      await this.prisma.notification.create({
        data: {
          userId: b.renterId,
          title: 'Upcoming return reminder',
          message: `Rental ${b.code} ends soon. Initiate return when ready and keep Return OTP handy.`,
          type: NotificationType.BOOKING,
          bookingId: b.id,
        },
      });
      await this.push.sendToUser(
        b.renterId,
        'Upcoming return reminder',
        `Rental ${b.code} ends soon. Initiate return when ready and keep Return OTP handy.`,
        { type: 'BOOKING', bookingId: b.id },
      );
    }
    return active.length;
  }

  /**
   * Move COMPLETED bookings' PENDING payouts to PROCESSING after a 24h cooling period
   * — ONLY when the owner has linked a UPI ID or Bank Account.
   * For unlinked owners, keep PENDING and send a single payout-setup reminder.
   */
  async queueCompletedPayouts(now = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - 24 * 3600 * 1000);
    const eligible = await this.prisma.payout.findMany({
      where: {
        status: PayoutStatus.PENDING,
        booking: { status: BookingStatus.COMPLETED, updatedAt: { lt: cutoff } },
      },
      include: {
        booking: { select: { code: true } },
        owner: {
          select: {
            payoutMethod: true,
            payoutUpiId: true,
            payoutAccountNumber: true,
          },
        },
      },
      take: 100,
    });
    if (eligible.length === 0) return 0;

    const readyIds: string[] = [];
    for (const po of eligible) {
      const hasUpi = po.owner?.payoutMethod === 'UPI' && Boolean(po.owner?.payoutUpiId?.trim());
      const hasBank = po.owner?.payoutMethod === 'BANK' && Boolean(po.owner?.payoutAccountNumber?.trim());
      if (hasUpi || hasBank) {
        readyIds.push(po.id);
        continue;
      }

      // Send one-time reminder per booking asking owner to link payout details
      const reminderTitle = 'Add UPI / Bank to receive payout';
      const alreadyReminded = await this.prisma.notification.findFirst({
        where: { userId: po.ownerId, bookingId: po.bookingId, title: reminderTitle },
        select: { id: true },
      });
      if (!alreadyReminded) {
        const message = `Your ₹${po.netPayout} payout for ${po.booking?.code || 'your rental'} is ready! Add your UPI ID or Bank Account in Earnings & Payouts.`;
        await this.prisma.notification.create({
          data: {
            userId: po.ownerId,
            title: reminderTitle,
            message,
            type: NotificationType.PAYMENT,
            bookingId: po.bookingId,
          },
        });
        await this.push.sendToUser(po.ownerId, reminderTitle, message, {
          type: 'PAYMENT',
          bookingId: po.bookingId,
          screen: 'earnings',
        });
      }
    }

    if (readyIds.length === 0) return 0;
    const res = await this.prisma.payout.updateMany({
      where: { id: { in: readyIds }, status: PayoutStatus.PENDING },
      data: { status: PayoutStatus.PROCESSING },
    });
    return res.count;
  }
}
