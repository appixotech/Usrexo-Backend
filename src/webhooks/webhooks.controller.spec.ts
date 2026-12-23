import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac } from 'crypto';
import { WebhooksController } from './webhooks.controller';

describe('WebhooksController rawBody HMAC verification', () => {
  const secret = 'rzp_whsec_test_12345';
  const config = { get: (k: string) => (k === 'RAZORPAY_WEBHOOK_SECRET' ? secret : undefined) } as ConfigService;

  it('accepts valid HMAC computed over exact rawBody bytes (even with non-compact JSON)', async () => {
    const prisma: any = { payment: { updateMany: jest.fn(), findUnique: jest.fn() }, payout: { updateMany: jest.fn() } };
    const ctrl = new WebhooksController(config, prisma);
    const rawBody = Buffer.from('{  "event":  "payment.captured", "gatewayRef": "RZP_1" }', 'utf8');
    const sig = createHmac('sha256', secret).update(rawBody).digest('hex');

    const res = await ctrl.handlePaymentWebhook({ rawBody } as any, sig, { event: 'payment.captured', gatewayRef: 'RZP_1' });
    expect(res).toEqual({ received: true, event: 'payment.captured', gatewayRef: 'RZP_1' });
  });

  it('rejects invalid HMAC signature with 400 BadRequestException', async () => {
    const prisma: any = { payment: { updateMany: jest.fn() } };
    const ctrl = new WebhooksController(config, prisma);
    const rawBody = Buffer.from('{"event":"refund.processed"}', 'utf8');
    await expect(
      ctrl.handlePaymentWebhook({ rawBody } as any, 'bad_signature_hex', { event: 'refund.processed' }),
    ).rejects.toThrow(BadRequestException);
  });
});
