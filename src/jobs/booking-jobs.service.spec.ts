import { BookingStatus, PayoutStatus } from '@prisma/client';
import { BookingJobsService } from './booking-jobs.service';

describe('BookingJobsService', () => {
  it('expires stale PENDING requests past respondBy and notifies renter', async () => {
    const update = jest.fn().mockResolvedValue({});
    const notifCreate = jest.fn().mockResolvedValue({});
    const prisma: any = {
      booking: {
        findMany: jest.fn().mockResolvedValue([{ id: 'b-1', code: 'USX-1001', renterId: 'u-1' }]),
        update,
      },
      notification: { create: notifCreate },
      $transaction: jest.fn((ops: Promise<any>[]) => Promise.all(ops)),
    };

    const push: any = { sendToUser: jest.fn().mockResolvedValue(undefined) };
    const jobs = new BookingJobsService(prisma, push);
    const count = await jobs.expireStalePendingRequests(new Date());
    expect(count).toBe(1);
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'b-1' },
        data: expect.objectContaining({ status: BookingStatus.CANCELLED }),
      }),
    );
    expect(notifCreate).toHaveBeenCalled();
  });

  it('queues only linked-owner COMPLETED payouts and reminds unlinked owners', async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const notifCreate = jest.fn().mockResolvedValue({});
    const prisma: any = {
      payout: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'po-ready',
            ownerId: 'u-1',
            bookingId: 'b-1',
            netPayout: 1000,
            booking: { code: 'USX-1001' },
            owner: { payoutMethod: 'UPI', payoutUpiId: 'owner@okaxis', payoutAccountNumber: null },
          },
          {
            id: 'po-unlinked',
            ownerId: 'u-2',
            bookingId: 'b-2',
            netPayout: 1500,
            booking: { code: 'USX-1002' },
            owner: { payoutMethod: null, payoutUpiId: null, payoutAccountNumber: null },
          },
        ]),
        updateMany,
      },
      notification: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: notifCreate,
      },
    };
    const push: any = { sendToUser: jest.fn().mockResolvedValue(undefined) };
    const jobs = new BookingJobsService(prisma, push);
    const count = await jobs.queueCompletedPayouts(new Date());
    expect(count).toBe(1);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['po-ready'] }, status: PayoutStatus.PENDING },
      data: { status: PayoutStatus.PROCESSING },
    });
    expect(notifCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ userId: 'u-2', bookingId: 'b-2' }),
      }),
    );
    expect(push.sendToUser).toHaveBeenCalledWith(
      'u-2',
      expect.any(String),
      expect.stringContaining('USX-1002'),
      expect.objectContaining({ screen: 'earnings' }),
    );
  });
});
