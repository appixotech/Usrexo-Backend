import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
  UnauthorizedException,
  createParamDecorator,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { UserRole } from '@prisma/client';

export interface AuthPayload {
  sub: string;
  role: UserRole;
  permissions?: string[];
  scope: 'app' | 'admin';
}

export const PERMISSION_KEY = 'required_permission';
export const RequirePermission = (permission: string) => SetMetadata(PERMISSION_KEY, permission);

export const CurrentUser = createParamDecorator((_data: unknown, ctx: ExecutionContext): AuthPayload => {
  const req = ctx.switchToHttp().getRequest();
  return req.user;
});

function extractBearer(req: any): string {
  const header = req.headers?.authorization || '';
  if (!header.startsWith('Bearer ')) {
    throw new UnauthorizedException('Missing or invalid Authorization header');
  }
  return header.slice(7);
}

@Injectable()
export class AppAuthGuard implements CanActivate {
  constructor(private jwt: JwtService, private config: ConfigService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const token = extractBearer(req);
    try {
      const payload = await this.jwt.verifyAsync<AuthPayload>(token, {
        secret: this.config.get<string>('JWT_APP_SECRET', 'dev-app-secret'),
      });
      if (payload.scope !== 'app') throw new UnauthorizedException('Invalid token scope');
      req.user = payload;
      return true;
    } catch {
      throw new UnauthorizedException('Invalid or expired app token');
    }
  }
}

@Injectable()
export class AdminAuthGuard implements CanActivate {
  constructor(
    private jwt: JwtService,
    private config: ConfigService,
    private reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const token = extractBearer(req);
    let payload: AuthPayload;
    try {
      payload = await this.jwt.verifyAsync<AuthPayload>(token, {
        secret: this.config.get<string>('JWT_ADMIN_SECRET', 'dev-admin-secret'),
      });
    } catch {
      throw new UnauthorizedException('Invalid or expired admin token');
    }

    if (payload.scope !== 'admin' || (payload.role !== UserRole.ADMIN && payload.role !== UserRole.SUPER_ADMIN)) {
      throw new ForbiddenException('Admin access required');
    }

    const requiredPerm = this.reflector.getAllAndOverride<string>(PERMISSION_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (requiredPerm && payload.role !== UserRole.SUPER_ADMIN) {
      if (!payload.permissions?.includes(requiredPerm)) {
        throw new ForbiddenException(`Missing admin permission: ${requiredPerm}`);
      }
    }

    req.user = payload;
    return true;
  }
}
