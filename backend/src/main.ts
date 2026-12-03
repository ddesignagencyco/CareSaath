import './config/load-env.js';
import { NestFactory } from '@nestjs/core';
import { Logger, RequestMethod, ValidationPipe } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import { AppModule } from './app.module.js';
import { RedisIoAdapter } from './realtime/redis-io.adapter.js';
import { apiAccessKeyMiddleware } from './common/middleware/api-access-key.js';
import { AllExceptionsFilter } from './common/filters/http-exception.filter.js';
import { PrismaService } from './common/prisma/prisma.service.js';
import { EmailService } from './email/email.service.js';
import { initWhatsApp } from './services/whatsappOtp.service.js';

function validateProductionSecrets(): void {
  if (process.env['NODE_ENV'] !== 'production' || process.env['VITEST']) {
    return;
  }
  const missing = [
    'JWT_ACCESS_SECRET',
    'JWT_REFRESH_SECRET',
    'CNIC_ENCRYPTION_KEY',
    'PAYOUT_ENCRYPTION_KEY',
  ].filter((name) => {
    const val = (process.env[name] ?? '').trim();
    return !val || val === 'change-me' || val.length < 16;
  });
  const medicalKey = (process.env['MEDICAL_ENCRYPTION_KEY'] ?? process.env['MEDICAL_DATA_KEY'] ?? '').trim();
  if (!medicalKey || medicalKey === 'change-me' || medicalKey.length < 16) {
    missing.push('MEDICAL_ENCRYPTION_KEY');
  }
  if (process.env['JWT_ACCESS_SECRET'] && process.env['JWT_ACCESS_SECRET'] === process.env['JWT_REFRESH_SECRET']) {
    missing.push('JWT_REFRESH_SECRET (must differ from JWT_ACCESS_SECRET)');
  }
  if (missing.length > 0) {
    throw new Error(`Invalid production secrets configuration: ${missing.join(', ')}`);
  }
}

async function bootstrap() {
  validateProductionSecrets();
  const app = await NestFactory.create(AppModule, { rawBody: true });
  // Behind Render's load balancer: trust the first proxy hop so req.ip (used by the
  // rate limiter) is the real client, not the proxy.
  app.getHttpAdapter().getInstance().set('trust proxy', 1);
  // Security headers (HSTS, nosniff, frameguard, referrer-policy, …). CSP/COEP are left
  // off: this host serves a cross-origin JSON API plus the Swagger UI and status page,
  // which load fonts/icons from CDNs that a strict default CSP would break.
  app.use(
    helmet({
      contentSecurityPolicy: false,
      crossOriginEmbedderPolicy: false,
    }),
  );
  app.setGlobalPrefix('api/v1', {
    exclude: [
      { path: 'health', method: RequestMethod.GET },
      { path: '', method: RequestMethod.GET },
    ],
  });
  // Fan socket events out through Redis so every API instance reaches its own connected clients.
  const socketAdapter = new RedisIoAdapter(app);
  socketAdapter.connectToRedis(process.env['REDIS_URL'] ?? 'redis://localhost:6379');
  app.useWebSocketAdapter(socketAdapter);
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.useGlobalFilters(new AllExceptionsFilter());
  // Allowed browser origins. Set CORS_ORIGINS (comma-separated) to your real production
  // domain(s); it defaults to the Render frontend app. localhost is permitted only outside production.
  const allowedOrigins = (process.env['CORS_ORIGINS'] ?? 'https://caresaath.onrender.com')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  const isProduction = process.env['NODE_ENV'] === 'production';
  app.enableCors({
    origin: isProduction ? allowedOrigins : [...allowedOrigins, /^http:\/\/localhost:\d+$/],
    exposedHeaders: ['Content-Disposition', 'X-Cache'],
    // Required so the browser sends/receives the httpOnly session cookies cross-origin.
    credentials: true,
  });
  // Shared-secret gate (off when API_ACCESS_KEY is unset). After CORS so preflights and 401s
  // still carry CORS headers; Socket.IO is gated separately via RedisIoAdapter's allowRequest.
  app.use(apiAccessKeyMiddleware(process.env['API_ACCESS_KEY']));

  const swaggerDescription = [
    '## Welcome to CareSaath API Documentation',
    'Home nursing and physiotherapy marketplace backend for Pakistan.',
    '',
    '---',
    '',
    '### Quick Interactive Guide (Try it out!)',
    '',
    '1. **Authentication Flow:**',
    '   - **Step 1:** Go to the **Auth** section and call `POST /api/v1/auth/otp/request` with any demo phone:',
    '     - **Admin:** `+923000000000`',
    '     - **Customer:** `+923001110001` (Ayesha Khan) or `+923001110002` (Bilal Ahmed)',
    '     - **Caregiver:** `+923001110011` (Fatima Noor - Nurse) or `+923001110012` (Ali Raza - Physio)',
    '   - **Step 2:** The OTP is delivered to the account holder via their configured channel (SMS / WhatsApp / email). Codes are never logged.',
    '   - **Step 3:** Call `POST /api/v1/auth/otp/verify` with the phone and OTP to obtain the `accessToken`.',
    '   - **Step 4:** Click the green **Authorize** button at the top right of this page and enter `Bearer <accessToken>`.',
    '',
    '2. **Feature Areas:**',
    '   - **Customer**: Search verified caregivers, manage patients/addresses, book visits, upload prescriptions, and track status.',
    '   - **Caregiver**: Register credentials, set weekly availability, accept requests, GPS/OTP check-in, and clinical visit notes.',
    '   - **Admin**: Approve/reject caregiver credentials, review safety incidents, resolve disputes, configure commissions, and export reports.',
  ].join('\n');

  const swaggerConfig = new DocumentBuilder()
    .setTitle('CareSaath Marketplace API')
    .setDescription(swaggerDescription)
    .setVersion('1.0')
    .addBearerAuth(
      {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        description: 'Enter your JWT access token obtained from /api/v1/auth/otp/verify',
      },
      'bearer',
    )
    .addTag('Auth', 'Phone OTP login, token refresh, and logout')
    .addTag('Customer - Profile', 'Customer account management and language preferences')
    .addTag('Customer - Patients', 'Patient profiles (self and family) with AES-256 encrypted medical context')
    .addTag('Customer - Addresses', 'Saved home/office addresses with geographic latitude/longitude')
    .addTag('Customer - Discovery', 'Public search for approved caregivers and public profile lookups')
    .addTag('Customer - Bookings', 'Booking creation (single/recurring), cancellations, rescheduling, and prescriptions')
    .addTag('Customer - Visits', 'Real-time visit progress tracking for customers')
    .addTag('Customer - Payments', 'Visit checkout and payment history')
    .addTag('Customer - Feedback & Safety', 'Star reviews, safety incident complaints, and SOS panic alert')
    .addTag('Caregiver - Profile', 'Onboarding registration, profile updates, credential documents and photo uploads')
    .addTag('Caregiver - Availability', 'Weekly recurring schedule rules and blackout date blocks')
    .addTag('Caregiver - Bookings', 'Incoming booking request management (accept or decline)')
    .addTag('Caregiver - Visits', 'En-route status, GPS & OTP check-in, check-out, and clinical notes')
    .addTag('Caregiver - Payments & Payouts', 'Cash collection confirmations, earnings balance, and withdrawal requests')
    .addTag('Caregiver - Safety', 'Caregiver home access and safety incident reports')
    .addTag('Disputes', 'Customer and caregiver visit dispute mediation')
    .addTag('Admin - Caregivers', 'Caregiver credential verification queue, approvals, re-verification, and suspensions')
    .addTag('Admin - Safety & Disputes', 'Platform safety incidents triage and dispute mediation')
    .addTag('Admin - Finance & Payouts', 'Specialty commission rate settings and caregiver withdrawal approvals')
    .addTag('Admin - Promos & Config', 'Discount promo codes and tunable runtime platform parameters')
    .addTag('Admin - Analytics & Reports', 'Business metrics overview and CSV data exports')
    .addTag('System & Health', 'PostgreSQL and Redis health check probes')
    .addTag('System & Webhooks', 'Payment gateway webhooks for asynchronous settlement')
    .addTag('System & Notifications', 'Dispatched SMS, Push, and WhatsApp notifications')
    .build();

  const enableSwagger = !isProduction || process.env['SWAGGER_ENABLED'] === 'true';
  if (enableSwagger) {
    const document = SwaggerModule.createDocument(app, swaggerConfig);
    SwaggerModule.setup('docs', app, document, {
      swaggerOptions: {
        persistAuthorization: true,
        docExpansion: 'none',
        filter: true,
        displayRequestDuration: true,
        tryItOutEnabled: true,
      },
      customSiteTitle: 'CareSaath API Docs',
    });
  }

  const port = process.env['PORT'] ?? 3000;
  await app.listen(port, '0.0.0.0');

  // Start the single persistent Baileys WhatsApp OTP socket once on boot (PostgreSQL auth state).
  const prisma = app.get(PrismaService);
  const email = app.get(EmailService);
  void initWhatsApp(prisma, email);

  const base = `http://localhost:${port}`;
  const logger = new Logger('Bootstrap');
  logger.log(`API base:       ${base}/api/v1`);
  if (enableSwagger) {
    logger.log(`Swagger UI:     ${base}/docs`);
    logger.log(`OpenAPI JSON:   ${base}/docs-json`);
  }
}
await bootstrap();
