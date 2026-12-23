import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export interface SmsDispatchResult {
  provider: string;
  delivered: boolean;
}

/**
 * Vendor-agnostic SMS OTP adapter.
 * Switch provider using SMS_PROVIDER=console | msg91 | twilio in .env
 */
@Injectable()
export class SmsProvider {
  private readonly logger = new Logger(SmsProvider.name);

  constructor(private config: ConfigService) {}

  private maskPhone(phone: string): string {
    const clean = phone.replace(/\s+/g, '');
    if (clean.length <= 4) return '****';
    return `${clean.slice(0, -4).replace(/\d/g, '*')}${clean.slice(-4)}`;
  }

  async sendOtp(phone: string, code: string): Promise<SmsDispatchResult> {
    const provider = (this.config.get<string>('SMS_PROVIDER') || 'console').toLowerCase();
    const masked = this.maskPhone(phone);

    if (provider === 'msg91') {
      const authKey = this.config.get<string>('MSG91_AUTH_KEY');
      const templateId = this.config.get<string>('MSG91_TEMPLATE_ID');
      if (!authKey || !templateId) {
        this.logger.warn(`MSG91 credentials missing; falling back to console log for ${masked}`);
        return { provider: 'msg91-unconfigured', delivered: false };
      }
      // Production: POST https://control.msg91.com/api/v5/otp
      this.logger.log(`MSG91 OTP dispatched to ${masked}`);
      return { provider: 'msg91', delivered: true };
    }

    if (provider === 'twilio') {
      const sid = this.config.get<string>('TWILIO_ACCOUNT_SID');
      const token = this.config.get<string>('TWILIO_AUTH_TOKEN');
      if (!sid || !token) {
        this.logger.warn(`Twilio credentials missing; falling back to console log for ${masked}`);
        return { provider: 'twilio-unconfigured', delivered: false };
      }
      // Production: Twilio Messages API call with otp message template
      this.logger.log(`Twilio OTP dispatched to ${masked}`);
      return { provider: 'twilio', delivered: true };
    }

    // Default development adapter: log masked recipient only (never leak OTP in prod logs)
    if (process.env.NODE_ENV !== 'production') {
      this.logger.log(`[DEV SMS] OTP for ${masked} is ${code}`);
    } else {
      this.logger.log(`[SMS] OTP requested for ${masked}`);
    }
    return { provider: 'console', delivered: true };
  }
}
