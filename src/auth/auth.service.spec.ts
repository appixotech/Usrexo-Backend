import { HttpException, HttpStatus, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { UserRole, UserStatus } from '@prisma/client';
import { AuthService, normalizePhone } from './auth.module';
import { SmsProvider } from './sms.provider';

describe('AuthService Security Hardening', () => {
  const jwt = new JwtService({});
  const config = new ConfigService({
    NODE_ENV: 'test',
    OTP_DEV_STATIC_CODE: '1234',
    JWT_APP_SECRET: 'test-app-secret',
    JWT_ADMIN_SECRET: 'test-admin-secret',
  });
  const sms = { sendOtp: jest.fn().mockResolvedValue({ provider: 'console', delivered: true }) } as unknown as SmsProvider;
  const firebase = { verifyIdToken: jest.fn(), getMessaging: jest.fn().mockReturnValue(null) } as any;

  it('normalizes 10-digit Indian phone numbers consistently', () => {
    expect(normalizePhone('9876543210')).toBe('+91 98765 43210');
    expect(normalizePhone('+919876543210')).toBe('+91 98765 43210');
    expect(normalizePhone('+91 98765 43210')).toBe('+91 98765 43210');
  });

  it('enforces 30-second OTP resend cooldown (429)', async () => {
    const prisma: any = {
      otpCode: {
        findFirst: jest.fn().mockResolvedValue({ createdAt: new Date(Date.now() - 5000) }),
      },
    };
    const service = new AuthService(prisma, jwt, config, sms, firebase);
    await expect(service.requestOtp('9876543210')).rejects.toMatchObject({
      status: HttpStatus.TOO_MANY_REQUESTS,
    });
  });

  it('invalidates previous unused OTPs when issuing a new OTP', async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const create = jest.fn().mockResolvedValue({ id: 'otp-2' });
    const prisma: any = {
      otpCode: {
        findFirst: jest.fn().mockResolvedValue(null),
        updateMany,
        create,
      },
      $transaction: jest.fn((ops: Promise<any>[]) => Promise.all(ops)),
    };
    const service = new AuthService(prisma, jwt, config, sms, firebase);
    const res = await service.requestOtp('9876543210');
    expect(res.sent).toBe(true);
    expect(updateMany).toHaveBeenCalledWith({
      where: { phone: '+91 98765 43210', purpose: 'LOGIN', consumed: false },
      data: { consumed: true },
    });
    expect(create).toHaveBeenCalled();
  });

  it('blocks suspended users from verifying OTP login (401)', async () => {
    const prisma: any = {
      otpCode: {
        findFirst: jest.fn().mockResolvedValue({ id: 'otp-1', code: '1234', consumed: false }),
        update: jest.fn().mockResolvedValue({}),
      },
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'u-susp',
          phone: '+91 98765 43210',
          role: UserRole.USER,
          status: UserStatus.SUSPENDED,
        }),
      },
    };
    const service = new AuthService(prisma, jwt, config, sms, firebase);
    await expect(service.verifyOtp('9876543210', '1234')).rejects.toThrow(UnauthorizedException);
  });

  it('prevents admin accounts from logging in via mobile OTP flow', async () => {
    const prisma: any = {
      otpCode: {
        findFirst: jest.fn().mockResolvedValue({ id: 'otp-1', code: '1234', consumed: false }),
        update: jest.fn().mockResolvedValue({}),
      },
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'admin-1',
          phone: '+91 90000 00001',
          role: UserRole.SUPER_ADMIN,
          status: UserStatus.ACTIVE,
        }),
      },
    };
    const service = new AuthService(prisma, jwt, config, sms, firebase);
    await expect(service.verifyOtp('+91 90000 00001', '1234')).rejects.toThrow(UnauthorizedException);
  });

  it('hides devOtp when NODE_ENV is production', async () => {
    const prodConfig = {
      get: (key: string) => ({ NODE_ENV: 'production', OTP_DEV_STATIC_CODE: '1234' } as Record<string, string>)[key],
    } as unknown as ConfigService;
    const prisma: any = {
      otpCode: {
        findFirst: jest.fn().mockResolvedValue(null),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        create: jest.fn().mockResolvedValue({ id: 'otp-prod' }),
      },
      $transaction: jest.fn((ops: Promise<any>[]) => Promise.all(ops)),
    };
    const service = new AuthService(prisma, jwt, prodConfig, sms, firebase);
    const res = await service.requestOtp('9876543210');
    expect((res as any).devOtp).toBeUndefined();
  });

  it('blocks admin accounts from logging in via Firebase social login', async () => {
    const fbMock = {
      verifyIdToken: jest.fn().mockResolvedValue({ uid: 'fb-1', email: 'raghaw@usrexo.in' }),
    } as any;
    const prisma: any = {
      user: {
        findUnique: jest.fn(({ where }: any) => {
          if (where.firebaseUid) return null;
          return { id: 'admin-1', email: 'raghaw@usrexo.in', role: UserRole.SUPER_ADMIN, status: UserStatus.ACTIVE };
        }),
      },
    };
    const service = new AuthService(prisma, jwt, config, sms, fbMock);
    await expect(service.firebaseLogin('valid-firebase-token-123456')).rejects.toThrow(UnauthorizedException);
  });
});
