import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { UserRole } from '@prisma/client';
import { AdminAuthGuard, AppAuthGuard } from './guards';

function makeContext(headers: Record<string, string>) {
  const req: any = { headers };
  return {
    switchToHttp: () => ({ getRequest: () => req }),
    getHandler: () => ({}),
    getClass: () => ({}),
    req,
  } as any;
}

describe('Auth & RBAC Isolation Guards', () => {
  const jwt = new JwtService({});
  const configValues: Record<string, string> = {
    JWT_APP_SECRET: 'test-app-secret-123456',
    JWT_ADMIN_SECRET: 'test-admin-secret-654321',
  };
  const config = {
    get: (key: string, defaultValue?: string) => configValues[key] ?? defaultValue,
  } as unknown as ConfigService;

  const makeReflector = (perm?: string) =>
    ({ getAllAndOverride: () => perm } as unknown as Reflector);

  it('allows valid App JWT on AppAuthGuard', async () => {
    const token = await jwt.signAsync(
      { sub: 'u-1', role: UserRole.USER, scope: 'app' },
      { secret: 'test-app-secret-123456' },
    );
    const guard = new AppAuthGuard(jwt, config);
    const ctx = makeContext({ authorization: `Bearer ${token}` });
    expect(await guard.canActivate(ctx)).toBe(true);
    expect(ctx.req.user.sub).toBe('u-1');
  });

  it('rejects missing bearer token with 401', async () => {
    const guard = new AppAuthGuard(jwt, config);
    await expect(guard.canActivate(makeContext({}))).rejects.toThrow(UnauthorizedException);
  });

  it('rejects App JWT on AdminAuthGuard with 401', async () => {
    const appToken = await jwt.signAsync(
      { sub: 'u-1', role: UserRole.USER, scope: 'app' },
      { secret: 'test-app-secret-123456' },
    );
    const adminGuard = new AdminAuthGuard(jwt, config, makeReflector('dashboard'));
    await expect(
      adminGuard.canActivate(makeContext({ authorization: `Bearer ${appToken}` })),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('rejects Admin JWT with wrong scope on AppAuthGuard', async () => {
    const adminToken = await jwt.signAsync(
      { sub: 'a-1', role: UserRole.ADMIN, scope: 'admin', permissions: ['products'] },
      { secret: 'test-admin-secret-654321' },
    );
    const appGuard = new AppAuthGuard(jwt, config);
    await expect(
      appGuard.canActivate(makeContext({ authorization: `Bearer ${adminToken}` })),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('allows restricted Ops Admin on permitted module and blocks unpermitted module (403)', async () => {
    const opsToken = await jwt.signAsync(
      { sub: 'a-ops', role: UserRole.ADMIN, scope: 'admin', permissions: ['products', 'bookings'] },
      { secret: 'test-admin-secret-654321' },
    );

    const allowedGuard = new AdminAuthGuard(jwt, config, makeReflector('products'));
    expect(await allowedGuard.canActivate(makeContext({ authorization: `Bearer ${opsToken}` }))).toBe(true);

    const blockedGuard = new AdminAuthGuard(jwt, config, makeReflector('settings'));
    await expect(
      blockedGuard.canActivate(makeContext({ authorization: `Bearer ${opsToken}` })),
    ).rejects.toThrow(ForbiddenException);
  });

  it('allows SUPER_ADMIN to bypass granular permission checks', async () => {
    const superToken = await jwt.signAsync(
      { sub: 'a-super', role: UserRole.SUPER_ADMIN, scope: 'admin', permissions: [] },
      { secret: 'test-admin-secret-654321' },
    );
    const settingsGuard = new AdminAuthGuard(jwt, config, makeReflector('settings'));
    expect(await settingsGuard.canActivate(makeContext({ authorization: `Bearer ${superToken}` }))).toBe(true);
  });
});
