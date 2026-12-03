import { Injectable, Logger, Module, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { BookingStatus, VisitStatus } from '../generated/prisma/client.js';
import { AuditService } from '../common/audit/audit.module.js';
import { scheduledVisitInstant, todayInPakistan } from '../common/pakistan-time.js';
import { PrismaService } from '../common/prisma/prisma.service.js';
import { RealtimeService } from '../realtime/realtime.service.js';
import { NotificationsModule, NotificationsService } from '../notifications/notifications.module.js';
import { CaregiversModule, CaregiversService } from '../caregivers/caregivers.module.js';
import { PlatformConfigModule, ConfigService } from '../config/platform-config.module.js';

const DEFAULT_INTERVAL_MINUTES = 5;
const OPEN_VISIT_STATUSES: VisitStatus[] = [
  VisitStatus.REQUESTED,
  VisitStatus.CONFIRMED,
  VisitStatus.EN_ROUTE,
  VisitStatus.CHECKED_IN,
  VisitStatus.IN_PROGRESS,
  VisitStatus.CHECKED_OUT,
];

export interface BookingExpiryResult {
  expired: number;
  noShows: number;
}

/**
 * Automated booking & visit reliability sweep:
 * 1) Enforces Booking.respondBy (immediate or scheduled): auto-declines unanswered
 *    requests so customers are freed promptly and optionally records a strike.
 * 2) Detects abandoned CONFIRMED visits past their scheduled window end + grace
 *    (`visit.noShowGraceMinutes`), cancels them to unblock the customer, and records
 *    a `NO_SHOW` strike on the caregiver.
 */
@Injectable()
export class BookingExpiryService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BookingExpiryService.name);
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    @Optional() private readonly realtime?: RealtimeService,
    @Optional() private readonly config?: ConfigService,
    @Optional() private readonly caregivers?: CaregiversService,
  ) {}

  onModuleInit(): void {
    const minutes = Number(process.env['BOOKING_EXPIRY_INTERVAL_MINUTES'] ?? DEFAULT_INTERVAL_MINUTES);
    const intervalMs = Math.max(1, minutes) * 60 * 1000;
    this.timer = setInterval(() => {
      void this.run();
    }, intervalMs);
    this.timer.unref?.();
    this.logger.log(`Booking expiry sweep scheduled every ${minutes} minute(s)`);
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /** Run one sweep pass (expired requests + abandoned no-shows). */
  async run(now = new Date()): Promise<BookingExpiryResult> {
    const expired = await this.expirePendingBookings(now);
    const noShows = await this.sweepNoShows(now);
    return { expired, noShows };
  }

  private async expirePendingBookings(now: Date): Promise<number> {
    const expired = await this.prisma.booking.findMany({
      where: { status: BookingStatus.REQUESTED, respondBy: { lt: now } },
      select: {
        id: true,
        customerId: true,
        caregiverId: true,
        promoCodeId: true,
        caregiver: { select: { userId: true } },
      },
    });
    const strikeOnExpiry = this.config
      ? await this.config.getNumber('caregiver.strikeOnExpiry').catch(() => 1)
      : 0;
    let count = 0;
    for (const booking of expired) {
      // Decline only if the booking is STILL requested. Guarding on status (an atomic
      // updateMany, not a blind update) prevents the sweep from clobbering a booking the
      // caregiver accepted in the instant between the read above and this write.
      const declined = await this.prisma.$transaction(async (tx) => {
        const res = await tx.booking.updateMany({
          where: { id: booking.id, status: BookingStatus.REQUESTED },
          data: {
            status: BookingStatus.DECLINED,
            cancelledAt: now,
            cancelReason: 'Expired: the caregiver did not respond in time',
          },
        });
        if (res?.count === 0) {
          return false;
        }
        await tx.visit.updateMany({
          where: { bookingId: booking.id, status: { in: [VisitStatus.REQUESTED, VisitStatus.CONFIRMED] } },
          data: { status: VisitStatus.DECLINED },
        });
        // No visit will happen, so give the one-time promo redemption back.
        if (booking.promoCodeId) {
          await tx.promoCode.updateMany({
            where: { id: booking.promoCodeId, usesCount: { gt: 0 } },
            data: { usesCount: { decrement: 1 } },
          });
        }
        return true;
      });
      if (!declined) {
        continue;
      }
      count++;
      await this.audit.log({
        actorId: null,
        action: 'booking.expired',
        entityType: 'Booking',
        entityId: booking.id,
      });
      await this.notifications.notify({
        userId: booking.customerId,
        event: 'booking.declined',
        payload: { bookingId: booking.id },
        message: 'Your booking request expired because the caregiver did not respond in time.',
      });
      this.realtime?.entityUpdated(
        { users: [booking.customerId, booking.caregiver.userId] },
        { type: 'booking', id: booking.id, action: 'expired', status: BookingStatus.DECLINED },
      );
      if (strikeOnExpiry >= 1 && this.caregivers) {
        await this.caregivers.recordStrike(booking.caregiverId, 'DECLINED', booking.id, {
          note: 'Booking request expired without response',
        });
      }
    }
    if (count > 0) {
      this.logger.log(`Booking expiry sweep: ${count} booking(s) auto-declined`);
    }
    return count;
  }

  /**
   * Find CONFIRMED visits that the caregiver never started (`EN_ROUTE` / `CHECKED_IN`)
   * even after `timeWindowEnd + visit.noShowGraceMinutes`, cancel them to release the
   * customer's open-booking lock, and record a `NO_SHOW` strike.
   */
  private async sweepNoShows(now: Date): Promise<number> {
    const graceMinutes = this.config
      ? await this.config.getNumber('visit.noShowGraceMinutes').catch(() => 30)
      : 0;
    if (graceMinutes <= 0) {
      return 0;
    }
    const today = todayInPakistan(now);
    const candidates = await this.prisma.visit.findMany({
      where: {
        status: VisitStatus.CONFIRMED,
        scheduledDate: { lte: today },
        booking: { status: BookingStatus.CONFIRMED },
      },
      select: {
        id: true,
        bookingId: true,
        scheduledDate: true,
        timeWindowEnd: true,
        booking: {
          select: {
            customerId: true,
            caregiverId: true,
            promoCodeId: true,
            caregiver: { select: { userId: true } },
          },
        },
      },
    });
    const overdue = candidates.filter(
      (v) =>
        scheduledVisitInstant(new Date(v.scheduledDate), v.timeWindowEnd).getTime() +
          graceMinutes * 60_000 <
        now.getTime(),
    );
    let count = 0;
    for (const visit of overdue) {
      const outcome = await this.prisma.$transaction(async (tx) => {
        if (typeof (tx as { $executeRaw?: unknown }).$executeRaw === 'function') {
          await (tx as { $executeRaw: (q: TemplateStringsArray, ...v: unknown[]) => Promise<unknown> })
            .$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`visit:${visit.id}`}))`;
        }
        const res = await tx.visit.updateMany({
          where: { id: visit.id, status: VisitStatus.CONFIRMED },
          data: { status: VisitStatus.CANCELLED },
        });
        if (res?.count === 0) {
          return { cancelled: false as const, bookingStatus: null };
        }
        await tx.visitStatusHistory.create({
          data: {
            visitId: visit.id,
            fromStatus: VisitStatus.CONFIRMED,
            toStatus: VisitStatus.CANCELLED,
            actorId: null,
          },
        });
        let bookingStatus: BookingStatus | null = null;
        const openCount = await tx.visit.count({
          where: { bookingId: visit.bookingId, status: { in: OPEN_VISIT_STATUSES } },
        });
        if (openCount === 0) {
          const completedCount = await tx.visit.count({
            where: { bookingId: visit.bookingId, status: VisitStatus.COMPLETED },
          });
          bookingStatus = completedCount > 0 ? BookingStatus.COMPLETED : BookingStatus.CANCELLED;
          await tx.booking.updateMany({
            where: { id: visit.bookingId, status: BookingStatus.CONFIRMED },
            data:
              bookingStatus === BookingStatus.CANCELLED
                ? {
                    status: BookingStatus.CANCELLED,
                    cancelledAt: now,
                    cancelReason: 'Caregiver no-show: did not start the visit in time',
                  }
                : { status: BookingStatus.COMPLETED },
          });
          if (bookingStatus === BookingStatus.CANCELLED && visit.booking.promoCodeId) {
            await tx.promoCode.updateMany({
              where: { id: visit.booking.promoCodeId, usesCount: { gt: 0 } },
              data: { usesCount: { decrement: 1 } },
            });
          }
        }
        return { cancelled: true as const, bookingStatus };
      });
      if (!outcome.cancelled) {
        continue;
      }
      count++;
      await this.audit.log({
        actorId: null,
        action: 'visit.no_show',
        entityType: 'Visit',
        entityId: visit.id,
        metadata: { bookingId: visit.bookingId, caregiverId: visit.booking.caregiverId },
      });
      await this.notifications.notify({
        userId: visit.booking.customerId,
        event: 'visit.no_show',
        payload: { bookingId: visit.bookingId, visitId: visit.id },
        message:
          'Your scheduled visit was cancelled because the caregiver did not start in time. You are free to book another caregiver.',
      });
      this.realtime?.entityUpdated(
        { users: [visit.booking.customerId, visit.booking.caregiver.userId] },
        {
          type: 'visit',
          id: visit.id,
          action: 'no_show',
          status: VisitStatus.CANCELLED,
          data: { bookingId: visit.bookingId },
        },
      );
      if (outcome.bookingStatus) {
        this.realtime?.entityUpdated(
          { users: [visit.booking.customerId, visit.booking.caregiver.userId] },
          {
            type: 'booking',
            id: visit.bookingId,
            action: outcome.bookingStatus === BookingStatus.CANCELLED ? 'cancelled' : 'completed',
            status: outcome.bookingStatus,
          },
        );
      }
      await this.caregivers?.recordStrike(visit.booking.caregiverId, 'NO_SHOW', visit.bookingId, {
        note: 'Automated no-show: scheduled visit window ended without starting',
      });
    }
    if (count > 0) {
      this.logger.log(`Visit no-show sweep: ${count} visit(s) closed and flagged`);
    }
    return count;
  }
}

@Module({
  imports: [NotificationsModule, PlatformConfigModule, CaregiversModule],
  providers: [BookingExpiryService],
  exports: [BookingExpiryService],
})
export class BookingExpiryModule {}
