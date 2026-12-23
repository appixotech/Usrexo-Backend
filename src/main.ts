import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { GlobalHttpExceptionFilter } from './common/http-exception.filter';
import { LoggingInterceptor } from './common/logging.interceptor';

function assertProductionEnv() {
  if (process.env.NODE_ENV !== 'production') return;
  const required = ['DATABASE_URL', 'JWT_APP_SECRET', 'JWT_ADMIN_SECRET'];
  const missing = required.filter((k) => !process.env[k] || process.env[k]!.length < 16);
  if (missing.length > 0) {
    throw new Error(`Missing or weak production env vars: ${missing.join(', ')}`);
  }
  if (process.env.OTP_DEV_STATIC_CODE) {
    throw new Error('OTP_DEV_STATIC_CODE must be unset when NODE_ENV=production');
  }
}

async function bootstrap() {
  assertProductionEnv();
  const app = await NestFactory.create(AppModule, { rawBody: true });

  app.use(helmet());
  const origins = (process.env.CORS_ORIGINS || 'http://localhost:5173,http://localhost:5174')
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  app.enableCors({
    origin: origins,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  app.useGlobalFilters(new GlobalHttpExceptionFilter());
  app.useGlobalInterceptors(new LoggingInterceptor());

  const config = new DocumentBuilder()
    .setTitle('Usrexo Marketplace API')
    .setDescription('Unified backend API serving Usrexo-App (/api/v1/*) and Usrexo-Admin (/api/v1/admin/*)')
    .setVersion('1.0')
    .addBearerAuth()
    .build();
  const doc = SwaggerModule.createDocument(app, config);
  SwaggerModule.setup('api/docs', app, doc);

  const port = Number(process.env.PORT || 4000);
  await app.listen(port, '0.0.0.0');
  console.log(`Usrexo API running at http://localhost:${port}`);
  console.log(`Swagger docs at   http://localhost:${port}/api/docs`);
}

bootstrap();
