import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as admin from 'firebase-admin';
import { existsSync, readFileSync } from 'fs';
import { resolve } from 'path';

@Injectable()
export class FirebaseAdminService implements OnModuleInit {
  private readonly logger = new Logger(FirebaseAdminService.name);
  private initialized = false;

  constructor(private config: ConfigService) {}

  onModuleInit() {
    this.ensureInitialized();
  }

  private ensureInitialized() {
    if (this.initialized) return true;
    if (admin.apps.length > 0) {
      this.initialized = true;
      return true;
    }

    const rawJson = this.config.get<string>('FIREBASE_SERVICE_ACCOUNT_JSON')?.trim();
    const jsonPath = this.config.get<string>('FIREBASE_SERVICE_ACCOUNT_PATH')?.trim();

    let serviceAccount: admin.ServiceAccount | null = null;
    try {
      if (rawJson) {
        serviceAccount = JSON.parse(rawJson) as admin.ServiceAccount;
      } else if (jsonPath) {
        const absPath = resolve(process.cwd(), jsonPath);
        if (existsSync(absPath)) {
          serviceAccount = JSON.parse(readFileSync(absPath, 'utf8')) as admin.ServiceAccount;
        } else {
          this.logger.warn(`FIREBASE_SERVICE_ACCOUNT_PATH not found at ${absPath}`);
        }
      }
    } catch (err) {
      this.logger.error(`Failed to parse Firebase service account credentials: ${(err as Error).message}`);
      return false;
    }

    if (!serviceAccount) {
      this.logger.warn(
        'Firebase Admin not configured yet (set FIREBASE_SERVICE_ACCOUNT_PATH or FIREBASE_SERVICE_ACCOUNT_JSON in .env). Auth/FCM running in dev standby mode.',
      );
      return false;
    }

    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
    });
    this.initialized = true;
    this.logger.log('Firebase Admin SDK initialized (Auth + FCM ready)');
    return true;
  }

  get isReady(): boolean {
    return this.ensureInitialized();
  }

  async verifyIdToken(idToken: string): Promise<admin.auth.DecodedIdToken> {
    if (!this.ensureInitialized()) {
      throw new Error('Firebase Admin is not configured on the server');
    }
    return admin.auth().verifyIdToken(idToken);
  }

  getMessaging(): admin.messaging.Messaging | null {
    if (!this.ensureInitialized()) return null;
    return admin.messaging();
  }
}
