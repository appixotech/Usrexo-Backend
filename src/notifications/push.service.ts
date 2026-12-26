import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { FirebaseAdminService } from '../firebase/firebase-admin.service';

/**
 * Push notification dispatcher powered by Firebase Cloud Messaging (FCM).
 * Automatically looks up registered device tokens from User.fcmTokens in Neon DB
 * and prunes stale/unregistered tokens returned by FCM.
 */
@Injectable()
export class PushNotificationService {
  private readonly logger = new Logger(PushNotificationService.name);

  constructor(
    private prisma: PrismaService,
    private firebase: FirebaseAdminService,
  ) {}

  async sendToUser(userId: string, title: string, body: string, data?: Record<string, string>) {
    const messaging = this.firebase.getMessaging();
    if (!messaging) {
      this.logger.debug(`[DEV PUSH] user=${userId} title="${title}"`);
      return { delivered: false, provider: 'console' };
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { fcmTokens: true },
    });
    const tokens = user?.fcmTokens?.filter(Boolean) ?? [];
    if (tokens.length === 0) {
      return { delivered: false, provider: 'fcm', reason: 'no_tokens' };
    }

    try {
      const response = await messaging.sendEachForMulticast({
        tokens,
        notification: { title, body },
        data: data ?? {},
        android: {
          priority: 'high',
          notification: { clickAction: 'FLUTTER_NOTIFICATION_CLICK' },
        },
        apns: { payload: { aps: { sound: 'default' } } },
      });

      // Prune invalid/expired device tokens so future sends stay fast and clean
      const invalidTokens: string[] = [];
      response.responses.forEach((r, idx) => {
        const code = r.error?.code;
        if (
          !r.success &&
          (code === 'messaging/invalid-registration-token' ||
            code === 'messaging/registration-token-not-registered')
        ) {
          invalidTokens.push(tokens[idx]);
        }
      });
      if (invalidTokens.length > 0) {
        const remaining = tokens.filter((t) => !invalidTokens.includes(t));
        await this.prisma.user.update({
          where: { id: userId },
          data: { fcmTokens: remaining },
        });
      }

      this.logger.log(
        `FCM push user=${userId}: ${response.successCount}/${tokens.length} delivered`,
      );
      return {
        delivered: response.successCount > 0,
        provider: 'fcm',
        successCount: response.successCount,
        failureCount: response.failureCount,
      };
    } catch (err) {
      this.logger.error(`FCM send failed for user=${userId}: ${(err as Error).message}`);
      return { delivered: false, provider: 'fcm', error: (err as Error).message };
    }
  }
}
