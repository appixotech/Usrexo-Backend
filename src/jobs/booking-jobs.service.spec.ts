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

  it('queues COMPLETED payouts after 24h cooling window', async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 3 });
    const prisma: any = { payout: { updateMany } };
    const push: any = { sendToUser: jest.fn().mockResolvedValue(undefined) };
    const jobs = new BookingJobsService(prisma, push);
    const count = await jobs.queueCompletedPayouts(new Date());
    expect(count).toBe(3);
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { status: PayoutStatus.PROCESSING },
      }),
    );
  });
});
