import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { PrismaModule } from './prisma/prisma.module';
import { FirebaseModule } from './firebase/firebase.module';
import { AuthNestModule } from './auth/auth-nest.module';
import { AppApiController } from './app-api/app-api.controller';
import { AdminApiController } from './admin-api/admin-api.controller';
import { WebhooksController } from './webhooks/webhooks.controller';
import { BookingJobsService } from './jobs/booking-jobs.service';
import { LocationService } from './app-api/location.service';
import { PushNotificationService } from './notifications/push.service';
import { ChatGateway } from './chat/chat.gateway';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    ThrottlerModule.forRoot([
      {
        name: 'default',
        ttl: 60 * 1000,
        limit: 120,
      },
    ]),
    PrismaModule,
    FirebaseModule,
    AuthNestModule,
  ],
  controllers: [AppApiController, AdminApiController, WebhooksController],
  providers: [
    BookingJobsService,
    LocationService,
    PushNotificationService,
    ChatGateway,
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
  ],
})
export class AppModule {}
