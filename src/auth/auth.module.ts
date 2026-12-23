import {
  Body,
  Controller,
  HttpException,
  HttpStatus,
  Injectable,
  Post,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsEmail, IsOptional, IsString, Matches, MinLength } from 'class-validator';
import * as bcrypt from 'bcryptjs';
import { createPublicKey, createVerify, timingSafeEqual } from 'crypto';
import { UserRole, UserStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { SmsProvider } from './sms.provider';
import { FirebaseAdminService } from '../firebase/firebase-admin.service';

export function normalizePhone(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 10) {
    return `+91 ${digits.slice(0, 5)} ${digits.slice(5)}`;
  }
  if (digits.length === 12 && digits.startsWith('91')) {
    const local = digits.slice(2);
    return `+91 ${local.slice(0, 5)} ${local.slice(5)}`;
  }
  return raw.trim();
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

export class RequestOtpDto {
  @ApiProperty({ example: '+91 98765 43210' })
  @IsString()
  @Matches(/^[+\d\s-]{10,16}$/, { message: 'Enter a valid mobile number' })
  phone!: string;
}

export class VerifyOtpDto {
  @ApiProperty({ example: '+91 98765 43210' })
  @IsString()
  @Matches(/^[+\d\s-]{10,16}$/, { message: 'Enter a valid mobile number' })
  phone!: string;

  @ApiProperty({ example: '1234' })
  @IsString()
  @MinLength(4)
  code!: string;
}

export class GoogleLoginDto {
  @ApiProperty({ description: 'Google OAuth ID token from google_sign_in SDK' })
  @IsString()
  @MinLength(20)
  idToken!: string;
}

export class AppleLoginDto {
  @ApiProperty({ description: 'Apple identityToken JWT from sign_in_with_apple SDK' })
  @IsString()
  @MinLength(20)
  identityToken!: string;

  @ApiPropertyOptional({ description: 'Full name (Apple only sends it on first sign-in)' })
  @IsOptional()
  @IsString()
  name?: string;
}

export class FirebaseLoginDto {
  @ApiProperty({ description: 'Firebase ID token obtained after Google/Apple sign-in' })
  @IsString()
  @MinLength(20)
  idToken!: string;

  @ApiPropertyOptional({ description: 'Optional display name (helpful on first Apple Sign-In)' })
  @IsOptional()
  @IsString()
  name?: string;

  @ApiPropertyOptional({ description: 'Optional FCM device token to register on login' })
  @IsOptional()
  @IsString()
  fcmToken?: string;
}

export class AdminLoginDto {
  @ApiProperty({ example: 'raghaw@usrexo.in' })
  @IsEmail()
  email!: string;

  @ApiProperty({ example: 'UsrexoAdmin@2026' })
  @IsString()
  @MinLength(6)
  password!: string;
}

const OTP_COOLDOWN_MS = 30 * 1000;
const OTP_EXPIRY_MS = 5 * 60 * 1000;

@Injectable()
export class AuthService {
  constructor(
    private prisma: PrismaService,
    private jwt: JwtService,
    private config: ConfigService,
    private sms: SmsProvider,
    private firebase: FirebaseAdminService,
  ) {}

  async requestOtp(phoneInput: string) {
    const phone = normalizePhone(phoneInput);

    // Enforce 30-second resend cooldown per phone number
    const latest = await this.prisma.otpCode.findFirst({
      where: { phone, purpose: 'LOGIN' },
      orderBy: { createdAt: 'desc' },
    });
    if (latest && Date.now() - latest.createdAt.getTime() < OTP_COOLDOWN_MS) {
      const waitSeconds = Math.ceil((OTP_COOLDOWN_MS - (Date.now() - latest.createdAt.getTime())) / 1000);
      throw new HttpException(
        `Please wait ${waitSeconds}s before requesting another OTP`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const isProd = this.config.get<string>('NODE_ENV') === 'production';
    const devStatic = !isProd ? this.config.get<string>('OTP_DEV_STATIC_CODE') : undefined;
    const code = devStatic || String(Math.floor(1000 + Math.random() * 9000));
    const expiresAt = new Date(Date.now() + OTP_EXPIRY_MS);

    // Invalidate all previously unused OTPs for this phone so only the latest code works
    await this.prisma.$transaction([
      this.prisma.otpCode.updateMany({
        where: { phone, purpose: 'LOGIN', consumed: false },
        data: { consumed: true },
      }),
      this.prisma.otpCode.create({
        data: { phone, code, purpose: 'LOGIN', expiresAt },
      }),
    ]);

    const dispatch = await this.sms.sendOtp(phone, code);

    return {
      sent: true,
      phone,
      provider: dispatch.provider,
      expiresInSeconds: Math.floor(OTP_EXPIRY_MS / 1000),
      resendAfterSeconds: Math.floor(OTP_COOLDOWN_MS / 1000),
      ...(!isProd ? { devOtp: code } : {}),
    };
  }

  async verifyOtp(phoneInput: string, code: string) {
    const phone = normalizePhone(phoneInput);
    const trimmedCode = code.trim();
    const isProd = this.config.get<string>('NODE_ENV') === 'production';
    const devStatic = !isProd ? this.config.get<string>('OTP_DEV_STATIC_CODE') : undefined;

    const record = await this.prisma.otpCode.findFirst({
      where: { phone, purpose: 'LOGIN', consumed: false, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
    });

    const matchesRecord = record ? safeEqual(record.code, trimmedCode) : false;
    const matchesDev = Boolean(devStatic && !isProd && safeEqual(devStatic, trimmedCode));

    if (!matchesRecord && !matchesDev) {
      throw new UnauthorizedException('Invalid or expired OTP');
    }

    if (record) {
      await this.prisma.otpCode.update({ where: { id: record.id }, data: { consumed: true } });
    }

    let user = await this.prisma.user.findUnique({ where: { phone } });
    const isNewUser = !user;

    if (!user) {
      user = await this.prisma.user.create({
        data: {
          phone,
          name: 'Usrexo Member',
          verifiedMobile: true,
          isOwnerEnabled: true,
          role: UserRole.USER,
        },
      });
    } else if (user.status === UserStatus.SUSPENDED) {
      throw new UnauthorizedException('Account is suspended. Contact Usrexo support.');
    } else if (user.role !== UserRole.USER) {
      throw new UnauthorizedException('Admin accounts must sign in via the Admin Console');
    }

    const accessToken = await this.jwt.signAsync(
      { sub: user.id, role: user.role, scope: 'app' },
      {
        secret: this.config.get<string>('JWT_APP_SECRET', 'dev-app-secret'),
        expiresIn: this.config.get<string>('JWT_APP_EXPIRES_IN', '30d'),
      },
    );

    const { passwordHash: _omit, ...safeUser } = user;
    return { accessToken, isNewUser, user: safeUser };
  }

  private parseClientIds(envKey: string): string[] {
    return (this.config.get<string>(envKey) || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }

  private async issueAppToken(user: any, isNewUser: boolean) {
    if (user.status === UserStatus.SUSPENDED) {
      throw new UnauthorizedException('Account is suspended. Contact Usrexo support.');
    }
    if (user.role !== UserRole.USER) {
      throw new UnauthorizedException('Admin accounts must sign in via the Admin Console');
    }

    const accessToken = await this.jwt.signAsync(
      { sub: user.id, role: user.role, scope: 'app' },
      {
        secret: this.config.get<string>('JWT_APP_SECRET', 'dev-app-secret'),
        expiresIn: this.config.get<string>('JWT_APP_EXPIRES_IN', '30d'),
      },
    );

    const { passwordHash: _omit, ...safeUser } = user;
    return { accessToken, isNewUser, user: safeUser };
  }

  private async verifyGoogleIdToken(idToken: string) {
    const res = await fetch(
      `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`,
    );
    if (!res.ok) {
      throw new UnauthorizedException('Invalid or expired Google token');
    }
    const payload = (await res.json()) as Record<string, string>;

    if (payload.iss !== 'https://accounts.google.com' && payload.iss !== 'accounts.google.com') {
      throw new UnauthorizedException('Invalid Google token issuer');
    }
    if (payload.email_verified !== 'true' || !payload.sub) {
      throw new UnauthorizedException('Google email must be verified');
    }

    const isProd = this.config.get<string>('NODE_ENV') === 'production';
    const allowedAudiences = this.parseClientIds('GOOGLE_CLIENT_IDS');
    if (isProd && allowedAudiences.length === 0) {
      throw new UnauthorizedException('Google Sign-In is not configured on the server');
    }
    if (allowedAudiences.length > 0 && !allowedAudiences.includes(payload.aud)) {
      throw new UnauthorizedException('Google token audience mismatch');
    }

    return {
      sub: payload.sub,
      email: payload.email?.trim().toLowerCase(),
      name: payload.name?.trim(),
      avatarUrl: payload.picture?.trim(),
    };
  }

  private async verifyAppleIdentityToken(identityToken: string) {
    const parts = identityToken.split('.');
    if (parts.length !== 3) {
      throw new UnauthorizedException('Malformed Apple identity token');
    }

    let header: { kid?: string; alg?: string };
    let payload: Record<string, any>;
    try {
      header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
      payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    } catch {
      throw new UnauthorizedException('Invalid Apple token encoding');
    }

    if (!header.kid || header.alg !== 'RS256') {
      throw new UnauthorizedException('Unsupported Apple token header');
    }

    const jwksRes = await fetch('https://appleid.apple.com/auth/keys');
    if (!jwksRes.ok) {
      throw new UnauthorizedException('Could not fetch Apple signing keys');
    }
    const { keys } = (await jwksRes.json()) as { keys: Array<Record<string, any>> };
    const jwk = keys.find((k) => k.kid === header.kid);
    if (!jwk) {
      throw new UnauthorizedException('Apple signing key not found');
    }

    const publicKey = createPublicKey({ key: jwk as any, format: 'jwk' });
    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${parts[0]}.${parts[1]}`);
    verifier.end();
    const signatureValid = verifier.verify(publicKey, Buffer.from(parts[2], 'base64url'));
    if (!signatureValid) {
      throw new UnauthorizedException('Invalid Apple token signature');
    }

    if (payload.iss !== 'https://appleid.apple.com' || !payload.sub) {
      throw new UnauthorizedException('Invalid Apple token issuer');
    }
    if (typeof payload.exp !== 'number' || payload.exp * 1000 < Date.now()) {
      throw new UnauthorizedException('Expired Apple identity token');
    }

    const isProd = this.config.get<string>('NODE_ENV') === 'production';
    const allowedAudiences = this.parseClientIds('APPLE_CLIENT_IDS');
    if (isProd && allowedAudiences.length === 0) {
      throw new UnauthorizedException('Apple Sign-In is not configured on the server');
    }
    if (allowedAudiences.length > 0 && !allowedAudiences.includes(String(payload.aud))) {
      throw new UnauthorizedException('Apple token audience mismatch');
    }

    return {
      sub: String(payload.sub),
      email: typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : undefined,
    };
  }

  async googleLogin(idToken: string) {
    const profile = await this.verifyGoogleIdToken(idToken);
    let user = await this.prisma.user.findUnique({ where: { googleId: profile.sub } });
    let isNewUser = false;

    if (!user && profile.email) {
      const existingByEmail = await this.prisma.user.findUnique({ where: { email: profile.email } });
      if (existingByEmail) {
        if (existingByEmail.status === UserStatus.SUSPENDED) {
          throw new UnauthorizedException('Account is suspended. Contact Usrexo support.');
        }
        if (existingByEmail.role !== UserRole.USER) {
          throw new UnauthorizedException('Admin accounts must sign in via the Admin Console');
        }
        user = await this.prisma.user.update({
          where: { id: existingByEmail.id },
          data: {
            googleId: profile.sub,
            basicVerified: true,
            ...(existingByEmail.avatarUrl ? {} : { avatarUrl: profile.avatarUrl }),
          },
        });
      }
    }

    if (!user) {
      isNewUser = true;
      user = await this.prisma.user.create({
        data: {
          googleId: profile.sub,
          email: profile.email,
          name: profile.name || 'Usrexo Member',
          avatarUrl: profile.avatarUrl,
          basicVerified: true,
          isOwnerEnabled: true,
          role: UserRole.USER,
        },
      });
    }

    return this.issueAppToken(user, isNewUser);
  }

  async appleLogin(identityToken: string, providedName?: string) {
    const profile = await this.verifyAppleIdentityToken(identityToken);
    let user = await this.prisma.user.findUnique({ where: { appleId: profile.sub } });
    let isNewUser = false;

    if (!user && profile.email) {
      const existingByEmail = await this.prisma.user.findUnique({ where: { email: profile.email } });
      if (existingByEmail) {
        if (existingByEmail.status === UserStatus.SUSPENDED) {
          throw new UnauthorizedException('Account is suspended. Contact Usrexo support.');
        }
        if (existingByEmail.role !== UserRole.USER) {
          throw new UnauthorizedException('Admin accounts must sign in via the Admin Console');
        }
        user = await this.prisma.user.update({
          where: { id: existingByEmail.id },
          data: { appleId: profile.sub, basicVerified: true },
        });
      }
    }

    if (!user) {
      isNewUser = true;
      user = await this.prisma.user.create({
        data: {
          appleId: profile.sub,
          email: profile.email,
          name: providedName?.trim() || 'Usrexo Member',
          basicVerified: true,
          isOwnerEnabled: true,
          role: UserRole.USER,
        },
      });
    }

    return this.issueAppToken(user, isNewUser);
  }

  async firebaseLogin(idToken: string, providedName?: string, fcmToken?: string) {
    let decoded;
    try {
      decoded = await this.firebase.verifyIdToken(idToken);
    } catch (err) {
      throw new UnauthorizedException(
        (err as Error).message || 'Invalid or expired Firebase ID token',
      );
    }

    const firebaseUid = decoded.uid;
    const email = decoded.email?.trim().toLowerCase();
    const displayName = providedName?.trim() || decoded.name?.trim() || 'Usrexo Member';
    const avatarUrl = decoded.picture?.trim();

    let user = await this.prisma.user.findUnique({ where: { firebaseUid } });
    let isNewUser = false;

    if (!user && email) {
      const existingByEmail = await this.prisma.user.findUnique({ where: { email } });
      if (existingByEmail) {
        if (existingByEmail.status === UserStatus.SUSPENDED) {
          throw new UnauthorizedException('Account is suspended. Contact Usrexo support.');
        }
        if (existingByEmail.role !== UserRole.USER) {
          throw new UnauthorizedException('Admin accounts must sign in via the Admin Console');
        }
        user = await this.prisma.user.update({
          where: { id: existingByEmail.id },
          data: {
            firebaseUid,
            basicVerified: true,
            ...(existingByEmail.avatarUrl ? {} : { avatarUrl }),
          },
        });
      }
    }

    if (!user) {
      isNewUser = true;
      user = await this.prisma.user.create({
        data: {
          firebaseUid,
          email,
          name: displayName,
          avatarUrl,
          basicVerified: true,
          isOwnerEnabled: true,
          role: UserRole.USER,
          ...(fcmToken?.trim() ? { fcmTokens: [fcmToken.trim()] } : {}),
        },
      });
    } else if (fcmToken?.trim() && !user.fcmTokens.includes(fcmToken.trim())) {
      user = await this.prisma.user.update({
        where: { id: user.id },
        data: { fcmTokens: [...user.fcmTokens, fcmToken.trim()].slice(-10) },
      });
    }

    return this.issueAppToken(user, isNewUser);
  }

  async adminLogin(email: string, password: string) {
    const user = await this.prisma.user.findUnique({
      where: { email: email.trim().toLowerCase() },
    });
    if (
      !user ||
      !user.passwordHash ||
      (user.role !== UserRole.ADMIN && user.role !== UserRole.SUPER_ADMIN)
    ) {
      throw new UnauthorizedException('Invalid admin credentials');
    }
    if (user.status === UserStatus.SUSPENDED) {
      throw new UnauthorizedException('Admin account is suspended');
    }

    const ok = await bcrypt.compare(password, user.passwordHash);
    if (!ok) throw new UnauthorizedException('Invalid admin credentials');

    const accessToken = await this.jwt.signAsync(
      { sub: user.id, role: user.role, permissions: user.adminPermissions, scope: 'admin' },
      {
        secret: this.config.get<string>('JWT_ADMIN_SECRET', 'dev-admin-secret'),
        expiresIn: this.config.get<string>('JWT_ADMIN_EXPIRES_IN', '12h'),
      },
    );

    const { passwordHash: _omit, ...safeAdmin } = user;
    return { accessToken, admin: safeAdmin };
  }
}

@ApiTags('App Auth')
@Controller('api/v1/auth')
export class AppAuthController {
  constructor(private auth: AuthService) {}

  @ApiOperation({ summary: 'Request 4-digit mobile OTP (rate-limited: 5 per 10 min)' })
  @Throttle({ default: { limit: 5, ttl: 10 * 60 * 1000 } })
  @Post('otp/request')
  requestOtp(@Body() dto: RequestOtpDto) {
    return this.auth.requestOtp(dto.phone);
  }

  @ApiOperation({ summary: 'Verify OTP and issue App JWT (scope: app)' })
  @Throttle({ default: { limit: 10, ttl: 5 * 60 * 1000 } })
  @Post('otp/verify')
  verifyOtp(@Body() dto: VerifyOtpDto) {
    return this.auth.verifyOtp(dto.phone, dto.code);
  }

  @ApiOperation({ summary: 'Sign in with Google ID token and issue App JWT (scope: app)' })
  @Throttle({ default: { limit: 15, ttl: 5 * 60 * 1000 } })
  @Post('google')
  googleLogin(@Body() dto: GoogleLoginDto) {
    return this.auth.googleLogin(dto.idToken);
  }

  @ApiOperation({ summary: 'Sign in with Apple identity token and issue App JWT (scope: app)' })
  @Throttle({ default: { limit: 15, ttl: 5 * 60 * 1000 } })
  @Post('apple')
  appleLogin(@Body() dto: AppleLoginDto) {
    return this.auth.appleLogin(dto.identityToken, dto.name);
  }

  @ApiOperation({ summary: 'Sign in with Firebase Auth ID token (Google/Apple) and issue App JWT' })
  @Throttle({ default: { limit: 15, ttl: 5 * 60 * 1000 } })
  @Post('firebase')
  firebaseLogin(@Body() dto: FirebaseLoginDto) {
    return this.auth.firebaseLogin(dto.idToken, dto.name, dto.fcmToken);
  }
}

@ApiTags('Admin Auth')
@Controller('api/v1/admin/auth')
export class AdminAuthController {
  constructor(private auth: AuthService) {}

  @ApiOperation({ summary: 'Admin Console email/password login (scope: admin, rate-limited)' })
  @Throttle({ default: { limit: 5, ttl: 60 * 1000 } })
  @Post('login')
  login(@Body() dto: AdminLoginDto) {
    return this.auth.adminLogin(dto.email, dto.password);
  }
}
