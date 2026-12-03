import { Module } from '@nestjs/common';
import type { MiddlewareConsumer, NestModule } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { AuditModule } from './common/audit/audit.module.js';
import { compressionMiddleware } from './common/middleware/compression.js';
import { PrismaModule } from './common/prisma/prisma.module.js';
import { RedisModule } from './common/redis/redis.module.js';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard.js';
import { RolesGuard } from './common/guards/roles.guard.js';
import { StorageModule } from './common/storage/storage.module.js';
import { AuthModule } from './auth/auth.module.js';
import { CsrfMiddleware } from './auth/csrf.middleware.js';
import { UsersModule } from './users/users.module.js';
import { PatientsModule } from './patients/patients.module.js';
import { AddressesModule } from './addresses/addresses.module.js';
import { CaregiversModule } from './caregivers/caregivers.module.js';
import { VerificationModule } from './verification/verification.module.js';
import { NotificationsModule } from './notifications/notifications.module.js';
import { BookingsModule } from './bookings/bookings.module.js';
import { CareRequestsModule } from './care-requests/care-requests.module.js';
import { BookingExpiryModule } from './bookings/booking-expiry.service.js';
import { VisitsModule } from './visits/visits.module.js';
import { FeedbackModule } from './feedback/feedback.module.js';
import { MedicalOrdersModule } from './medical-orders/medical-orders.module.js';
import { ChatModule } from './chat/chat.module.js';
import { PaymentsModule } from './payments/payments.module.js';
import { PayoutsModule } from './payouts/payouts.module.js';
import { CommissionsModule } from './commissions/commissions.module.js';
import { PromosModule } from './promos/promos.module.js';
import { DisputesModule } from './disputes/disputes.module.js';
import { AdminAnalyticsModule } from './admin/analytics.module.js';
import { AdminSafetyModule } from './admin/safety.module.js';
import { AdminCallLogsModule } from './admin/call-logs.module.js';
import { AdminCustomersModule } from './admin/customers.module.js';
import { AdminBookingsModule } from './admin/bookings.module.js';
import { AdminAuditLogsModule } from './admin/audit-logs.module.js';
import { IceServersModule } from './realtime/ice-servers.module.js';
import { PlatformConfigModule } from './config/platform-config.module.js';
import { RetentionModule } from './common/retention/retention.module.js';
import { RealtimeModule } from './realtime/realtime.module.js';
import { EmailModule } from './email/email.module.js';
import { FirebaseModule } from './firebase/firebase.module.js';
import { WhatsAppModule } from './whatsapp/whatsapp.module.js';
import { EditorialModule } from './editorial/editorial.module.js';

/**
 * Global request throttle (a blanket DoS/abuse guard, in addition to the stricter
 * per-phone OTP throttling in AuthService). Kept generous by default because
 * Pakistani mobile carriers heavily share IPs via CGNAT, so a low per-IP cap would
 * punish many legitimate users on one address; tune with THROTTLE_LIMIT / THROTTLE_TTL_MS.
 */
const THROTTLE_TTL_MS = Number(process.env['THROTTLE_TTL_MS'] ?? 60_000);
const THROTTLE_LIMIT = Number(process.env['THROTTLE_LIMIT'] ?? 600);

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, envFilePath: ['../.env', '.env'] }),
    ThrottlerModule.forRoot({
      throttlers: [{ ttl: THROTTLE_TTL_MS, limit: THROTTLE_LIMIT }],
      // Don't rate-limit automated test runs (e2e hammers endpoints in a tight loop)
      // or non-HTTP contexts (WebSockets/microservices have no HTTP response headers).
      skipIf: (context) => process.env['NODE_ENV'] === 'test' || context.getType() !== 'http',
    }),
    PrismaModule,
    RedisModule,
    AuditModule,
    StorageModule,
    RealtimeModule,
    AuthModule,
    UsersModule,
    PatientsModule,
    AddressesModule,
    CaregiversModule,
    VerificationModule,
    NotificationsModule,
    BookingsModule,
    CareRequestsModule,
    BookingExpiryModule,
    VisitsModule,
    FeedbackModule,
    MedicalOrdersModule,
    ChatModule,
    PaymentsModule,
    PayoutsModule,
    CommissionsModule,
    PromosModule,
    DisputesModule,
    AdminAnalyticsModule,
    AdminSafetyModule,
    AdminCallLogsModule,
    AdminCustomersModule,
    AdminBookingsModule,
    AdminAuditLogsModule,
    IceServersModule,
    PlatformConfigModule,
    RetentionModule,
    EmailModule,
    FirebaseModule,
    WhatsAppModule,
    EditorialModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    // Throttle first, so floods are shed before auth/role work runs.
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(compressionMiddleware()).forRoutes('*');
    consumer.apply(CsrfMiddleware).forRoutes('*');
  }
}
