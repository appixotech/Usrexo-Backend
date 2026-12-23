import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  Logger,
  Post,
  RawBodyRequest,
  Req,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import { Request } from 'express';
import { createHmac, timingSafeEqual } from 'crypto';
import { DepositStatus, PaymentStatus, PayoutStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

@ApiTags('Webhooks')
@Controller('api/v1/webhooks')
export class WebhooksController {
  private readonly logger = new Logger(WebhooksController.name);

  constructor(private config: ConfigService, private prisma: PrismaService) {}

  verifySignature(rawBody: Buffer, signature: string | undefined, secret: string): boolean {
    if (!signature) return false;
    const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(signature, 'utf8');
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  @ApiOperation({ summary: 'Payment gateway webhook handler (HMAC-SHA256 verified against rawBody)' })
  @Post('payments')
  async handlePaymentWebhook(
    @Req() req: RawBodyRequest<Request>,
    @Headers('x-razorpay-signature') sig: string | undefined,
    @Body() payload: Record<string, any>,
  ) {
    const secret = this.config.get<string>('RAZORPAY_WEBHOOK_SECRET');
    const rawBuf = req.rawBody ?? Buffer.from(JSON.stringify(payload ?? {}), 'utf8');

    // Enforce HMAC verification against exact raw request bytes whenever secret is configured
    if (secret && !this.verifySignature(rawBuf, sig, secret)) {
      this.logger.warn('Rejected payment webhook due to invalid HMAC signature');
      throw new BadRequestException('Invalid webhook signature');
    }

    const event: string = payload?.event ?? 'unknown';
    const gatewayRef: string | undefined =
      payload?.payload?.payment?.entity?.id ?? payload?.gatewayRef;

    if (gatewayRef && event === 'refund.processed') {
      await this.prisma.payment.updateMany({
        where: { gatewayRef },
        data: { status: PaymentStatus.REFUNDED, depositStatus: DepositStatus.REFUNDED },
      });
    } else if (gatewayRef && event === 'payout.processed') {
      const payment = await this.prisma.payment.findUnique({ where: { gatewayRef } });
      if (payment) {
        await this.prisma.payout.updateMany({
          where: { bookingId: payment.bookingId },
          data: { status: PayoutStatus.PAID, processedAt: new Date() },
        });
      }
    }

    return { received: true, event, gatewayRef: gatewayRef ?? null };
  }
}
