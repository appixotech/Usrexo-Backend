import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  async onModuleInit() {
    if (process.env.DATABASE_URL) {
      await this.$connect().catch((err) => {
        console.warn('Database connection deferred:', err.message);
      });
    }
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
