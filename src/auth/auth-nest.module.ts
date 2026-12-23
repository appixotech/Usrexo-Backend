import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { AdminAuthController, AppAuthController, AuthService } from './auth.module';
import { SmsProvider } from './sms.provider';

@Module({
  imports: [JwtModule.register({})],
  controllers: [AppAuthController, AdminAuthController],
  providers: [AuthService, SmsProvider],
  exports: [AuthService, JwtModule, SmsProvider],
})
export class AuthNestModule {}
