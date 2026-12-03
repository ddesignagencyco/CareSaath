import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Injectable,
  Module,
  NotFoundException,
  Optional,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UnauthorizedException,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiProperty,
  ApiPropertyOptional,
  ApiTags,
} from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { createHash, randomInt } from 'node:crypto';
import {
  IsDateString,
  IsEnum,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import {
  BookingStatus,
  CheckMethod,
  OtpPurpose,
  PaymentMethod,
  PaymentStatus,
  Prisma,
  UserRole,
  VisitStatus,
} from '../generated/prisma/client.js';
import { AuditService } from '../common/audit/audit.module.js';
import { decryptMaybe, deriveKey } from '../common/crypto/field-encryption.js';
import type { AuthUser } from '../common/decorators/current-user.decorator.js';
import { CurrentUser } from '../common/decorators/current-user.decorator.js';
import { Roles } from '../common/decorators/roles.decorator.js';
import { Paginated, paginate } from '../common/dto/pagination.js';
import { PrismaService } from '../common/prisma/prisma.service.js';
import { RedisService } from '../common/redis/redis.module.js';
import { StorageService, withFileUrl } from '../common/storage/storage.module.js';
import { RealtimeEvents, RealtimeService } from '../realtime/realtime.service.js';
import { NotificationsModule, NotificationsService } from '../notifications/notifications.module.js';
import { EmailModule } from '../email/email.module.js';
import { WhatsAppModule } from '../whatsapp/whatsapp.module.js';
import { SmsService } from '../auth/sms.service.js';
import { PlatformConfigModule, ConfigService } from '../config/platform-config.module.js';
import { CaregiversModule, CaregiversService } from '../caregivers/caregivers.module.js';
import { distanceMeters } from '../common/geo.js';
import { scheduledVisitInstant } from '../common/pakistan-time.js';

/** FR-CG7 check-in OTP verification limits. */
const CHECKIN_OTP_MAX_ATTEMPTS = 5;
/** An OTP may be issued before arrival (check-in) or while care is under way (check-out). */
const VISIT_OTP_STATUSES: VisitStatus[] = [
  VisitStatus.CONFIRMED,
  VisitStatus.EN_ROUTE,
  VisitStatus.CHECKED_IN,
  VisitStatus.IN_PROGRESS,
];
/**
 * Live GPS tracking while EN_ROUTE (FR: "track the visit live"). The caregiver
 * app posts a fix roughly every 10-15s; the last one is cached briefly so a
 * reconnecting customer gets it immediately, and purged once the caregiver
 * checks in (no long-term location retention).
 */
const VISIT_LOCATION_TTL_SECONDS = Number(process.env['VISIT_LOCATION_TTL_SECONDS'] ?? 300);
/** Rough average travel speed used only for the ETA estimate shown to the customer. */
const VISIT_LOCATION_AVERAGE_SPEED_KMH = Number(process.env['VISIT_LOCATION_AVERAGE_SPEED_KMH'] ?? 25);
/**
 * How old the caregiver's background GPS fix (CaregiverProfile.currentLat/Lng, refreshed
 * by the app's ambient location sharing) may be and still seed a *fallback* ETA before the
 * first per-visit fix streams in. Keeps the customer's timer from sitting on "waiting…".
 */
const VISIT_LOCATION_FALLBACK_MAX_AGE_MINUTES = Number(
  process.env['VISIT_LOCATION_FALLBACK_MAX_AGE_MINUTES'] ?? 30,
);

/** Shape returned to the customer's live visit tracker. `estimate` marks a pre-stream ambient fix. */
export type VisitLocationFix = {
  visitId: string;
  lat: number;
  lng: number;
  at: string;
  etaMinutes: number;
  estimate?: boolean;
};

/** Straight-line ETA (minutes) from a point to the visit address, at the configured travel speed. */
function estimateEtaMinutes(
  fromLat: number,
  fromLng: number,
  toLat: number,
  toLng: number,
): number {
  const meters = distanceMeters(fromLat, fromLng, toLat, toLng);
  return Math.max(0, Math.round(((meters / 1000) * 60) / VISIT_LOCATION_AVERAGE_SPEED_KMH));
}

/**
 * Max GPS drift (metres) forgiven on a geofenced check-in/out. A phone fix is
 * only accurate to tens of metres, so a caregiver standing at the door can read
 * just outside a tight radius. We widen the radius by the device-reported
 * accuracy, capped here so a wildly inaccurate fix can't defeat the geofence.
 */
const GPS_ACCURACY_TOLERANCE_METERS = 75;

/** A booking is complete once none of its visits is in one of these states. */
const OPEN_VISIT_STATUSES: VisitStatus[] = [
  VisitStatus.REQUESTED,
  VisitStatus.CONFIRMED,
  VisitStatus.EN_ROUTE,
  VisitStatus.CHECKED_IN,
  VisitStatus.IN_PROGRESS,
  VisitStatus.CHECKED_OUT,
];

/** Active or pending-completion visits: caregiver cannot start another visit while one is open here. */
const BLOCKING_ACTIVE_VISIT_STATUSES: VisitStatus[] = [
  VisitStatus.EN_ROUTE,
  VisitStatus.CHECKED_IN,
  VisitStatus.IN_PROGRESS,
  VisitStatus.CHECKED_OUT,
];

/** Combine a visit's scheduled date with its time-window start (Pakistan time, UTC+5) into one UTC instant. */
export function scheduledStartAt(visit: { scheduledDate: Date; timeWindowStart: string }): Date {
  return scheduledVisitInstant(visit.scheduledDate, visit.timeWindowStart);
}

/** Re-exported so existing `from '../visits/visits.module.js'` imports keep working. */
export { distanceMeters };

/** Must match the key used by PatientsModule to encrypt medical context. */
const MEDICAL_KEY = deriveKey('MEDICAL_ENCRYPTION_KEY', 'caresaath-dev-medical-key');

/** Decrypt the patient's medical context for the caregiver (FR-CG6). */
function presentVisit<T extends { booking: { patient: { medicalContext: string | null } } }>(
  visit: T,
): T {
  return {
    ...visit,
    booking: {
      ...visit.booking,
      patient: {
        ...visit.booking.patient,
        medicalContext: decryptMaybe(visit.booking.patient.medicalContext, MEDICAL_KEY),
      },
    },
  };
}

/**
 * Privacy (customer<->caregiver boundary): the caregiver never sees the
 * customer's phone number; the two parties contact each other via in-app
 * chat/call instead. The internal `loadForCaregiver` still selects it (needed
 * server-side to send the check-in OTP), so this strips it only from
 * responses actually returned to the caregiver.
 */
function omitCustomerPhone<T extends { status?: VisitStatus; booking: { customer: { phone: string; email?: string | null }; patient?: { medicalContext?: string | null; [k: string]: unknown }; address?: { addressLine?: string | null; [k: string]: unknown } | null } }>(visit: T) {
  const { phone, email, ...customer } = visit.booking.customer;
  void phone;
  void email;
  const unacceptedOrClosed =
    visit.status === VisitStatus.REQUESTED ||
    visit.status === VisitStatus.DECLINED ||
    visit.status === VisitStatus.CANCELLED;
  const patient =
    unacceptedOrClosed && visit.booking.patient
      ? { ...visit.booking.patient, medicalContext: null }
      : visit.booking.patient;
  const address =
    unacceptedOrClosed && visit.booking.address
      ? { ...visit.booking.address, addressLine: '' }
      : visit.booking.address;
  return {
    ...visit,
    booking: {
      ...visit.booking,
      customer,
      ...(patient !== undefined ? { patient } : {}),
      ...(address !== undefined ? { address } : {}),
    },
  };
}

/**
 * Visit state machine (TRD §6.3). Transitions are enforced here only; every
 * accepted transition writes a VisitStatusHistory row and notifies the customer.
 */
const ALLOWED_TRANSITIONS: Record<VisitStatus, VisitStatus[]> = {
  REQUESTED: [VisitStatus.CONFIRMED, VisitStatus.DECLINED, VisitStatus.CANCELLED],
  CONFIRMED: [VisitStatus.EN_ROUTE, VisitStatus.CANCELLED],
  EN_ROUTE: [VisitStatus.CHECKED_IN],
  CHECKED_IN: [VisitStatus.IN_PROGRESS],
  IN_PROGRESS: [VisitStatus.CHECKED_OUT],
  CHECKED_OUT: [VisitStatus.COMPLETED],
  COMPLETED: [],
  DECLINED: [],
  CANCELLED: [],
};

export function canTransition(from: VisitStatus, to: VisitStatus): boolean {
  return ALLOWED_TRANSITIONS[from]?.includes(to) ?? false;
}

export class CheckInDto {
  @ApiPropertyOptional({ enum: CheckMethod, default: CheckMethod.GPS, example: CheckMethod.GPS })
  @IsOptional()
  @IsEnum(CheckMethod)
  method?: CheckMethod;

  @ApiPropertyOptional({ example: 31.516300, description: 'Latitude coordinate (required when method is GPS)' })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(-90)
  @Max(90)
  lat?: number;

  @ApiPropertyOptional({ example: 74.345200, description: 'Longitude coordinate (required when method is GPS)' })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(-180)
  @Max(180)
  lng?: number;

  @ApiPropertyOptional({ example: 35, description: 'GPS accuracy in metres reported by the device; widens the geofence by up to this (capped) to absorb drift' })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  accuracy?: number;

  @ApiPropertyOptional({ example: '123456', description: '6-digit OTP code received from customer (required when method is OTP)' })
  @IsOptional()
  @IsString()
  @MinLength(4)
  @MaxLength(8)
  code?: string;
}

export class VisitNoteDto {
  @ApiProperty({
    example: 'Vitals normal (BP 120/80, pulse 72). Wound dressing replaced with sterile gauze. Patient reported no pain.',
    description: 'Clinical visit summary note',
  })
  @IsString()
  @MinLength(1)
  @MaxLength(4000)
  summary!: string;
}

export class UpdateVisitLocationDto {
  @ApiProperty({ example: 31.5204, description: 'Caregiver current latitude' })
  @IsNumber()
  @Min(-90)
  @Max(90)
  lat!: number;

  @ApiProperty({ example: 74.3587, description: 'Caregiver current longitude' })
  @IsNumber()
  @Min(-180)
  @Max(180)
  lng!: number;
}

export class ListVisitsQueryDto {
  @ApiPropertyOptional({ enum: VisitStatus, description: 'Filter by visit lifecycle status' })
  @IsOptional()
  @IsEnum(VisitStatus)
  status?: VisitStatus;

  @ApiPropertyOptional({ example: '2026-10-25', description: 'Filter by scheduled date (YYYY-MM-DD)' })
  @IsOptional()
  @IsDateString()
  date?: string;

  @ApiPropertyOptional({ example: '2026-10-25', description: 'Only visits scheduled on or after this date (YYYY-MM-DD)' })
  @IsOptional()
  @IsDateString()
  from?: string;

  @ApiPropertyOptional({ example: '2026-10-31', description: 'Only visits scheduled on or before this date (YYYY-MM-DD)' })
  @IsOptional()
  @IsDateString()
  to?: string;

  @ApiPropertyOptional({ enum: ['asc', 'desc'], default: 'asc', description: 'Sort by scheduled date' })
  @IsOptional()
  @IsIn(['asc', 'desc'])
  sort: 'asc' | 'desc' = 'asc';

  @ApiPropertyOptional({ example: 1, default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page = 1;

  @ApiPropertyOptional({ example: 20, default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit = 20;
}

@Injectable()
export class VisitsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly redis: RedisService,
    private readonly sms: SmsService,
    private readonly config: ConfigService,
    private readonly caregivers: CaregiversService,
    @Optional() private readonly storage?: StorageService,
    @Optional() private readonly realtime?: RealtimeService,
  ) { }

  /** Prescriptions on the booking get a viewable `url` (the storage key stays internal). */
  private async withPrescriptionUrls<
    T extends { booking: { prescriptions: Array<{ fileKey: string }> } },
  >(visit: T) {
    const storage = this.storage;
    if (!storage) return visit;
    const prescriptions = await Promise.all(
      visit.booking.prescriptions.map(async ({ fileKey, ...rest }) => {
        const { url } = await withFileUrl(storage, { fileKey });
        return { ...rest, url };
      }),
    );
    return { ...visit, booking: { ...visit.booking, prescriptions } };
  }

  private async checkinTtlSeconds(): Promise<number> {
    return this.config.getNumber('otp.checkinTtlSeconds');
  }

  private hashOtp(code: string): string {
    return createHash('sha256').update(code).digest('hex');
  }

  private checkInOtpKey(visitId: string): string {
    return `otp:${OtpPurpose.VISIT_CHECKIN}:${visitId}`;
  }

  private async caregiverProfileId(user: AuthUser): Promise<string> {
    const profile = await this.prisma.caregiverProfile.findUnique({
      where: { userId: user.sub },
      select: { id: true },
    });
    if (!profile) {
      throw new NotFoundException('Caregiver profile not found');
    }
    return profile.id;
  }

  private visitInclude() {
    return {
      booking: {
        include: {
          patient: true,
          address: true,
          prescriptions: true,
          customer: { select: { id: true, phone: true, fullName: true, email: true } },
          caregiver: {
            select: {
              id: true,
              // No raw license number in customer/caregiver-facing visit responses (privacy).
              licenseBody: true,
              specialty: true,
              ratingAverage: true,
              ratingCount: true,
              user: { select: { fullName: true } },
            },
          },
        },
      },
      statusHistory: { orderBy: { at: 'asc' as const } },
      note: true,
      review: true,
      payments: {
        select: {
          id: true,
          method: true,
          status: true,
          amount: true,
          caregiverAmount: true,
          paidAt: true,
          customerConfirmedAt: true,
          caregiverConfirmedAt: true,
        },
        orderBy: { createdAt: 'desc' as const },
      },
    } satisfies Prisma.VisitInclude;
  }

  /**
   * OTP alone must not let a caregiver check in from across the city. While a
   * visit is EN_ROUTE the app streams the caregiver's location every few
   * seconds, so require that last known fix to be near the visit address before
   * an OTP check-in (or an OTP request) is allowed. This gives web and mobile
   * the same distance validation the GPS path already has.
   */
  private async assertCaregiverNearVisit(
    visitId: string,
    visit: { booking: { address: { latitude: Prisma.Decimal | number | string; longitude: Prisma.Decimal | number | string } | null; caregiverId?: string | null } },
    action: string,
  ): Promise<void> {
    const radius = await this.config.getNumber('visit.geofenceRadiusMeters');
    if (radius <= 0 || !visit.booking.address) return;
    if (process.env.NODE_ENV === 'development' && process.env.ENFORCE_GEOFENCE_DEV !== 'true') {
      return;
    }

    // Primary source: the per-visit GPS stream written by POST
    // /caregiver/visits/:id/location. Mobile sends this every ~12s while
    // EN_ROUTE and never persists an ambient location, so validating only the
    // caregiver profile would reject every mobile OTP check-in. The Redis entry
    // has a short TTL, so any value found here is already a current fix.
    let lat: number | null = null;
    let lng: number | null = null;
    const streamed = await this.redis.client.get(this.visitLocationKey(visitId));
    if (streamed) {
      try {
        const fix = JSON.parse(streamed) as { lat?: number; lng?: number };
        if (fix.lat != null && fix.lng != null) {
          lat = Number(fix.lat);
          lng = Number(fix.lng);
        }
      } catch {
        // Corrupt key (e.g. a different value reusing this key): use the
        // ambient fix below rather than blocking a legitimate arrival.
      }
    }

    // Fallback: the ambient PATCH /caregiver/location heartbeat used by web.
    if (lat == null || lng == null) {
      if (!visit.booking.caregiverId) return;
      const profile = await this.prisma.caregiverProfile.findUnique({
        where: { id: visit.booking.caregiverId },
        select: { currentLat: true, currentLng: true, locationUpdatedAt: true },
      });
      if (!profile || profile.currentLat == null || profile.currentLng == null) {
        throw new BadRequestException(
          `Your live location is unavailable. Turn on location sharing and reach the visit address before you ${action}.`,
        );
      }
      const fixAgeMs = profile.locationUpdatedAt
        ? Date.now() - new Date(profile.locationUpdatedAt).getTime()
        : Number.POSITIVE_INFINITY;
      if (fixAgeMs > VISIT_LOCATION_FALLBACK_MAX_AGE_MINUTES * 60 * 1000) {
        throw new BadRequestException(
          `Your location is out of date. Wait for a fresh GPS fix before you ${action}.`,
        );
      }
      lat = Number(profile.currentLat);
      lng = Number(profile.currentLng);
    }

    const meters = distanceMeters(
      lat,
      lng,
      Number(visit.booking.address.latitude),
      Number(visit.booking.address.longitude),
    );
    if (meters > radius) {
      throw new BadRequestException(
        `You are about ${Math.round(meters)} m from the visit address; ${action} is allowed within ${radius} m`,
      );
    }
  }

  /** Reject GPS fixes that are further from the visit address than the configured radius. */
  private async assertWithinGeofence(
    address: { latitude: Prisma.Decimal | number | string; longitude: Prisma.Decimal | number | string } | null,
    lat: number,
    lng: number,
    action: string,
    accuracy?: number,
  ) {
    const radius = await this.config.getNumber('visit.geofenceRadiusMeters');
    if (radius <= 0 || !address) return;
    const meters = distanceMeters(lat, lng, Number(address.latitude), Number(address.longitude));
    // Forgive GPS drift up to the device-reported accuracy (capped), so a fix
    // that lands just outside the radius but is itself uncertain still passes.
    const tolerance = Math.min(Math.max(accuracy ?? 0, 0), GPS_ACCURACY_TOLERANCE_METERS);
    if (meters > radius + tolerance) {
      throw new BadRequestException(
        `You are about ${Math.round(meters)} m from the visit address; ${action} is allowed within ${radius} m`,
      );
    }
  }

  private async loadForCaregiver(user: AuthUser, id: string) {
    const caregiverId = await this.caregiverProfileId(user);
    const visit = await this.prisma.visit.findFirst({
      where: { id, booking: { caregiverId } },
      include: this.visitInclude(),
    });
    if (!visit) {
      throw new NotFoundException('Visit not found');
    }
    return this.withPrescriptionUrls(presentVisit(visit));
  }

  private async loadForCustomer(user: AuthUser, id: string) {
    const visit = await this.prisma.visit.findFirst({
      where: { id, booking: { customerId: user.sub } },
      include: this.visitInclude(),
    });
    if (!visit) {
      throw new NotFoundException('Visit not found');
    }
    return this.withPrescriptionUrls(presentVisit(visit));
  }

  async listCaregiver(user: AuthUser, query: ListVisitsQueryDto): Promise<Paginated<unknown>> {
    const caregiverId = await this.caregiverProfileId(user);
    const scheduledDate: Prisma.DateTimeFilter = {};
    if (query.date) {
      scheduledDate.equals = new Date(query.date);
    } else {
      if (query.from) scheduledDate.gte = new Date(query.from);
      if (query.to) scheduledDate.lte = new Date(query.to);
    }
    const where: Prisma.VisitWhereInput = {
      booking: { caregiverId },
      ...(query.status ? { status: query.status } : {}),
      ...(Object.keys(scheduledDate).length > 0 ? { scheduledDate } : {}),
    };
    const [total, items] = await this.prisma.$transaction([
      this.prisma.visit.count({ where }),
      this.prisma.visit.findMany({
        where,
        orderBy: { scheduledDate: query.sort },
        skip: (query.page - 1) * query.limit,
        take: query.limit,
        include: {
          booking: {
            include: { patient: { select: { name: true, relationship: true } }, address: true },
          },
        },
      }),
    ]);
    return paginate(items, query.page, query.limit, total);
  }

  /** FR-CG6, FR-C9, FR-C11: full visit context for the assigned caregiver. */
  async getCaregiver(user: AuthUser, id: string) {
    return omitCustomerPhone(await this.loadForCaregiver(user, id));
  }

  /** FR-C9, FR-C11: customer view of a visit, including the note when present. */
  getCustomer(user: AuthUser, id: string) {
    return this.loadForCustomer(user, id);
  }

  /** Shared transition helper: validates, persists history and notifies. */
  private async transition(
    actor: AuthUser,
    visitId: string,
    to: VisitStatus,
    extra: Prisma.VisitUpdateInput = {},
  ) {
    const visit = await this.prisma.visit.findUnique({
      where: { id: visitId },
      include: {
        booking: {
          include: {
            customer: { select: { id: true, phone: true } },
            caregiver: { select: { id: true, userId: true, user: { select: { fullName: true } } } },
          },
        },
      },
    });
    if (!visit) {
      throw new NotFoundException('Visit not found');
    }
    if (!canTransition(visit.status, to)) {
      throw new BadRequestException(`Cannot move visit from ${visit.status} to ${to}`);
    }
    if (to === VisitStatus.EN_ROUTE && !(visit.booking as { isImmediate?: boolean } | null)?.isImmediate) {
      await this.assertNotTooEarly(visit, 'start travel');
    }
    const from = visit.status;
    let bookingCompleted = false;
    const cgId = (visit.booking.caregiver as { id?: string } | null)?.id;
    const updated = await this.prisma.$transaction(async (tx) => {
      if (typeof (tx as { $executeRaw?: unknown }).$executeRaw === 'function') {
        await (tx as { $executeRaw: (q: TemplateStringsArray, ...v: unknown[]) => Promise<unknown> })
          .$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`visit:${visitId}`}))`;
        if (to === VisitStatus.EN_ROUTE && cgId) {
          await (tx as { $executeRaw: (q: TemplateStringsArray, ...v: unknown[]) => Promise<unknown> })
            .$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`cg:${cgId}`}))`;
        }
      }
      if (typeof (tx.visit as { findUnique?: unknown } | undefined)?.findUnique === 'function') {
        const current = await tx.visit.findUnique({ where: { id: visitId }, select: { status: true } });
        if (current && current.status !== from) {
          throw new BadRequestException(`Cannot move visit from ${current.status} to ${to}`);
        }
      }
      if (to === VisitStatus.EN_ROUTE && cgId) {
        if (typeof (tx.visit as { count?: unknown } | undefined)?.count === 'function') {
          const activeInTx = await tx.visit.count({
            where: {
              id: { not: visitId },
              booking: { caregiverId: cgId },
              status: { in: BLOCKING_ACTIVE_VISIT_STATUSES },
            },
          });
          if (activeInTx > 0) {
            throw new BadRequestException(
              'You already have an active visit or pending checkout; complete it before starting another visit',
            );
          }
        }
      }
      const result = await tx.visit.update({
        where: { id: visitId },
        data: { status: to, ...extra },
      });
      await tx.visitStatusHistory.create({
        data: { visitId, fromStatus: from, toStatus: to, actorId: actor.sub },
      });
      if (to === VisitStatus.COMPLETED) {
        const open = await tx.visit.count({
          where: { bookingId: visit.bookingId, status: { in: OPEN_VISIT_STATUSES } },
        });
        if (open === 0) {
          const closed = await tx.booking.updateMany({
            where: { id: visit.bookingId, status: BookingStatus.CONFIRMED },
            data: { status: BookingStatus.COMPLETED },
          });
          bookingCompleted = closed.count > 0;
        }
      }
      return result;
    });
    if (from === VisitStatus.EN_ROUTE && to !== VisitStatus.EN_ROUTE) {
      // Leaving EN_ROUTE (normally CHECKED_IN) stops the live-location stream
      // and purges the cached fix; location is never retained beyond this window.
      await this.redis.client.del(this.visitLocationKey(visitId));
    }
    await this.audit.log({
      actorId: actor.sub,
      action: `visit.${to.toLowerCase()}`,
      entityType: 'Visit',
      entityId: visitId,
      metadata: { from, to },
    });
    const caregiverUserId = visit.booking.caregiver?.userId;
    if (bookingCompleted) {
      await this.audit.log({
        actorId: actor.sub,
        action: 'booking.completed',
        entityType: 'Booking',
        entityId: visit.bookingId,
      });
      for (const userId of [visit.booking.customer.id, caregiverUserId]) {
        if (userId) {
          await this.notifications.notify({
            userId,
            event: 'booking.completed',
            payload: { bookingId: visit.bookingId },
            message: 'All visits in this booking are complete.',
          });
        }
      }
    }
    const parties = { users: [visit.booking.customer.id, caregiverUserId] };
    this.realtime?.entityUpdated(parties, {
      type: 'visit',
      id: visitId,
      action: to.toLowerCase(),
      status: to,
      data: { bookingId: visit.bookingId },
    });
    if (bookingCompleted) {
      this.realtime?.entityUpdated(parties, {
        type: 'booking',
        id: visit.bookingId,
        action: 'completed',
        status: BookingStatus.COMPLETED,
      });
    }
    const cgName = visit.booking.caregiver?.user?.fullName?.trim() || 'Your caregiver';
    const serviceMap: Record<string, string> = {
      DOCTOR: 'Doctor Consultation',
      NURSING: 'Nursing Care',
      PHYSIOTHERAPY: 'Physiotherapy',
      POST_SURGERY_CARE: 'Post-Surgery Care',
      ELDERLY_CARE: 'Elderly Care',
    };
    const service =
      (visit.booking.serviceType && serviceMap[visit.booking.serviceType]) ||
      'care visit';
    const visitMessage = (() => {
      switch (to) {
        case VisitStatus.EN_ROUTE:
          return `${cgName} is on the way for your ${service}. Open CareSaath to track live arrival.`;
        case VisitStatus.CHECKED_IN:
          return `${cgName} has arrived for your ${service}.`;
        case VisitStatus.IN_PROGRESS:
          return `${cgName} has started your ${service}.`;
        case VisitStatus.CHECKED_OUT:
          return `${cgName} has checked out of your ${service}. Visit notes are being finalized.`;
        case VisitStatus.COMPLETED:
          return `Your ${service} with ${cgName} is complete. Visit notes are ready and you can now share your review.`;
        default:
          return `Your ${service} with ${cgName} is now ${to.replace(/_/g, ' ').toLowerCase()}.`;
      }
    })();
    await this.notifications.notify({
      userId: visit.booking.customer.id,
      phone: visit.booking.customer.phone,
      event: `visit.${to.toLowerCase()}`,
      payload: { visitId, bookingId: visit.bookingId, status: to },
      message: visitMessage,
    });
    return updated;
  }

  /** FR-C9 / TRD §6.3: "Visit day arrives" caregiver action. */
  async enRoute(user: AuthUser, id: string) {
    const caregiverId = await this.caregiverProfileId(user);
    const activeElsewhere = await this.prisma.visit.count({
      where: {
        id: { not: id },
        booking: { caregiverId },
        status: { in: BLOCKING_ACTIVE_VISIT_STATUSES },
      },
    });
    if (activeElsewhere > 0) {
      throw new BadRequestException(
        'You already have an active visit or pending checkout; complete it before starting another visit',
      );
    }
    return this.runCaregiverTransition(user, id, VisitStatus.EN_ROUTE, {
      enRouteAt: new Date(),
    });
  }

  private visitLocationKey(visitId: string): string {
    return `visit:location:${visitId}`;
  }

  /**
   * Live GPS fix while the caregiver is EN_ROUTE. Relayed to the customer only
   * (never persisted in Postgres) and cached briefly in Redis so a
   * reconnecting customer can fetch the last fix immediately.
   */
  async updateLocation(user: AuthUser, id: string, dto: UpdateVisitLocationDto) {
    const caregiverId = await this.caregiverProfileId(user);
    const visit = await this.prisma.visit.findFirst({
      where: { id, booking: { caregiverId } },
      select: {
        status: true,
        booking: {
          select: {
            customerId: true,
            address: { select: { latitude: true, longitude: true } },
          },
        },
      },
    });
    if (!visit) {
      throw new NotFoundException('Visit not found');
    }
    if (visit.status !== VisitStatus.EN_ROUTE) {
      throw new BadRequestException(
        `Location can only be shared while the visit is EN_ROUTE (now ${visit.status})`,
      );
    }
    const meters = distanceMeters(
      dto.lat,
      dto.lng,
      Number(visit.booking.address.latitude),
      Number(visit.booking.address.longitude),
    );
    const etaMinutes = Math.max(0, Math.round(meters / 1000 / VISIT_LOCATION_AVERAGE_SPEED_KMH * 60));
    const now = new Date();
    const payload = { visitId: id, lat: dto.lat, lng: dto.lng, at: now.toISOString(), etaMinutes };
    await this.redis.client.set(
      this.visitLocationKey(id),
      JSON.stringify(payload),
      'EX',
      VISIT_LOCATION_TTL_SECONDS,
    );
    // Keep the caregiver's real last-known GPS in sync so a brief gap or Render
    // restart never drops the live route back to null.
    void Promise.resolve(
      this.prisma.caregiverProfile.update({
        where: { id: caregiverId },
        data: { currentLat: dto.lat, currentLng: dto.lng, locationUpdatedAt: now },
      }),
    ).catch(() => undefined);
    this.realtime?.emit({ users: [visit.booking.customerId] }, RealtimeEvents.visitLocation, payload);
    return { ok: true as const };
  }

  /**
   * Live fix for the customer's own visit tracker. Prefers the streamed per-visit fix; if none
   * is in Redis, uses the caregiver's last real GPS position (CaregiverProfile.currentLat/Lng).
   * Returns null when no real GPS exists — never fabricates a fake ETA or fake coordinates.
   */
  async getLocation(user: AuthUser, id: string): Promise<VisitLocationFix | null> {
    const visit = await this.prisma.visit.findFirst({
      where: { id, booking: { customerId: user.sub } },
      select: {
        id: true,
        status: true,
        enRouteAt: true,
        booking: {
          select: {
            address: { select: { latitude: true, longitude: true } },
            caregiver: { select: { currentLat: true, currentLng: true, locationUpdatedAt: true } },
          },
        },
      },
    });
    if (!visit) {
      throw new NotFoundException('Visit not found');
    }
    const cached = await this.redis.client.get(this.visitLocationKey(id));
    if (cached) {
      return JSON.parse(cached) as VisitLocationFix;
    }
    const cg = visit.booking?.caregiver;
    const addr = visit.booking?.address;
    if (
      visit.status === VisitStatus.EN_ROUTE &&
      cg?.currentLat != null &&
      cg.currentLng != null &&
      cg.locationUpdatedAt != null &&
      addr
    ) {
      const ageMs = Date.now() - new Date(cg.locationUpdatedAt).getTime();
      if (ageMs <= VISIT_LOCATION_FALLBACK_MAX_AGE_MINUTES * 60_000) {
        const lat = Number(cg.currentLat);
        const lng = Number(cg.currentLng);
        if (Number.isFinite(lat) && Number.isFinite(lng) && (lat !== 0 || lng !== 0)) {
          return {
            visitId: id,
            lat,
            lng,
            at: new Date(cg.locationUpdatedAt).toISOString(),
            etaMinutes: estimateEtaMinutes(lat, lng, Number(addr.latitude), Number(addr.longitude)),
            estimate: true,
          };
        }
      }
    }
    return null;
  }

  /**
   * FR-CG7: issue a check-in OTP to the *customer's* phone. The customer reads
   * the code to the caregiver, who then checks in with method=OTP.
   */
  async requestCheckInOtp(user: AuthUser, id: string) {
    const visit = await this.loadForCaregiver(user, id);
    if (!VISIT_OTP_STATUSES.includes(visit.status)) {
      throw new BadRequestException(
        `An OTP can only be issued for a confirmed, en-route or in-progress visit (now ${visit.status})`,
      );
    }
    // Always verify proximity before issuing arrival or departure OTP.
    await this.assertCaregiverNearVisit(id, visit, visit.status === VisitStatus.EN_ROUTE ? 'check in' : 'check out');
    const code = randomInt(100000, 999999).toString();
    const codeHash = this.hashOtp(code);
    const key = this.checkInOtpKey(id);
    const ttlSeconds = await this.checkinTtlSeconds();
    await this.redis.client.set(key, codeHash, 'EX', ttlSeconds);
    await this.prisma.otpCode.create({
      data: {
        userId: visit.booking.customer.id,
        phone: visit.booking.customer.phone,
        codeHash,
        purpose: OtpPurpose.VISIT_CHECKIN,
        visitId: id,
        expiresAt: new Date(Date.now() + ttlSeconds * 1000),
      },
    });
    await this.sms.sendOtp(visit.booking.customer.phone, code, {
      purpose: OtpPurpose.VISIT_CHECKIN,
      visitId: id,
      email: visit.booking.customer.email ?? null,
      fullName: visit.booking.customer.fullName ?? null,
      phone: visit.booking.customer.phone,
    });
    await this.audit.log({
      actorId: user.sub,
      action: 'visit.checkin_otp.requested',
      entityType: 'Visit',
      entityId: id,
    });
    const allowOtpEcho =
      process.env['VISIT_OTP_DEV_ECHO'] === 'true' &&
      process.env['NODE_ENV'] !== 'production' &&
      process.env['RENDER'] !== 'true';
    const devCode = allowOtpEcho ? code : undefined;
    return { ttlSeconds, sentTo: visit.booking.customer.phone, ...(devCode ? { devCode } : {}) };
  }

  /** Validate and consume a check-in OTP; throws on mismatch or expiry. */
  private async verifyCheckInOtp(visitId: string, code: string | undefined) {
    const key = this.checkInOtpKey(visitId);
    const stored = await this.redis.client.get(key);
    if (!stored) {
      throw new UnauthorizedException('Check-in OTP expired or not requested');
    }
    const attemptsKey = `${key}:attempts`;
    const attempts = await this.redis.client.incr(attemptsKey);
    if (attempts === 1) {
      await this.redis.client.expire(attemptsKey, await this.checkinTtlSeconds());
    }
    if (attempts > CHECKIN_OTP_MAX_ATTEMPTS) {
      await this.redis.client.del(key, attemptsKey);
      throw new UnauthorizedException('Too many attempts, request a new OTP');
    }
    if (!code || stored !== this.hashOtp(code)) {
      throw new UnauthorizedException('Invalid check-in OTP');
    }
    await this.redis.client.del(key, attemptsKey);
    await this.prisma.otpCode.updateMany({
      where: { visitId, purpose: OtpPurpose.VISIT_CHECKIN, consumedAt: null },
      data: { consumedAt: new Date() },
    });
  }

  /** FR-CG7: check in with GPS or OTP confirmation. */
  async checkIn(user: AuthUser, id: string, dto: CheckInDto) {
    const method = dto.method ?? CheckMethod.GPS;
    if (method === CheckMethod.GPS && (dto.lat === undefined || dto.lng === undefined)) {
      throw new BadRequestException('GPS check-in requires lat and lng');
    }
    // Validate the state first so a valid OTP is never burned on a check-in that cannot happen.
    const visit = await this.loadForCaregiver(user, id);
    if (visit.status !== VisitStatus.EN_ROUTE) {
      throw new BadRequestException(`Cannot move visit from ${visit.status} to CHECKED_IN`);
    }
    await this.assertNotTooEarly(visit);
    if (method === CheckMethod.GPS) {
      await this.assertWithinGeofence(visit.booking.address, dto.lat!, dto.lng!, 'check-in', dto.accuracy);
    } else {
      await this.assertCaregiverNearVisit(id, visit, 'check in');
      await this.verifyCheckInOtp(id, dto.code);
    }
    const checkInAt = new Date();
    const result = await this.runCaregiverTransition(user, id, VisitStatus.CHECKED_IN, {
      checkInAt,
      checkInMethod: method,
      checkInLat: dto.lat ?? null,
      checkInLng: dto.lng ?? null,
    });
    await this.assertNotLate(visit, checkInAt);
    return result;
  }

  /**
   * Check-in is an arrival confirmation, so it cannot happen long before the
   * booked window. This rule lives on the server so the mobile app and the web
   * app can never disagree about whether a caregiver is allowed to check in.
   * Visits without timing data (legacy rows) are left alone.
   */
  private async assertNotTooEarly(
    visit: {
      scheduledDate?: Date | string | null;
      timeWindowStart?: string | null;
    },
    action: 'check in' | 'start travel' = 'check in',
  ): Promise<void> {
    if (!visit.scheduledDate || !visit.timeWindowStart) return;
    const configured = await this.config.getNumber('visit.earlyArrivalGraceMinutes').catch(() => 30);
    const grace = action === 'start travel' ? Math.min(configured > 0 ? configured : 30, 30) : configured;
    if (grace <= 0) return;
    const start = scheduledStartAt({
      scheduledDate: new Date(visit.scheduledDate),
      timeWindowStart: visit.timeWindowStart,
    });
    const earliest = new Date(start.getTime() - grace * 60 * 1000);
    if (new Date() < earliest) {
      const minutes = Math.max(1, Math.round((start.getTime() - Date.now()) / 60_000));
      throw new BadRequestException(
        `You can ${action} only ${grace} minutes before the visit starts (still ${minutes} minutes away)`,
      );
    }
  }

  /** A caregiver who checks in well past their window start gets a strike. */
  private async assertNotLate(
    visit: { booking: { caregiver: { id: string } | null }; bookingId: string; scheduledDate: Date; timeWindowStart: string },
    checkInAt: Date,
  ): Promise<void> {
    const caregiverId = visit.booking.caregiver?.id;
    if (!caregiverId) return;
    const graceMinutes = await this.config.getNumber('visit.lateArrivalGraceMinutes');
    const deadline = new Date(scheduledStartAt(visit).getTime() + graceMinutes * 60 * 1000);
    if (checkInAt > deadline) {
      await this.caregivers.recordStrike(caregiverId, 'LATE_ARRIVAL', visit.bookingId);
    }
  }

  /** FR-CG7: check out; care moves to IN_PROGRESS then CHECKED_OUT. */
  async checkOut(user: AuthUser, id: string, dto: CheckInDto) {
    const visit = await this.loadForCaregiver(user, id);
    const method = dto.method ?? CheckMethod.GPS;
    if (method === CheckMethod.GPS && (dto.lat === undefined || dto.lng === undefined)) {
      throw new BadRequestException('GPS check-out requires lat and lng');
    }
    if (visit.status !== VisitStatus.CHECKED_IN && visit.status !== VisitStatus.IN_PROGRESS) {
      throw new BadRequestException(`Cannot move visit from ${visit.status} to CHECKED_OUT`);
    }
    if (method === CheckMethod.GPS) {
      await this.assertWithinGeofence(visit.booking.address, dto.lat!, dto.lng!, 'check-out', dto.accuracy);
    } else {
      await this.assertCaregiverNearVisit(id, visit, 'check out');
      await this.verifyCheckInOtp(id, dto.code);
    }
    if (visit.status === VisitStatus.CHECKED_IN) {
      await this.runCaregiverTransition(user, id, VisitStatus.IN_PROGRESS, {});
    }
    return this.runCaregiverTransition(user, id, VisitStatus.CHECKED_OUT, {
      checkOutAt: new Date(),
      checkOutMethod: method,
      checkOutLat: dto.lat ?? null,
      checkOutLng: dto.lng ?? null,
    });
  }

  /**
   * A visit cannot be closed until its payment is verified: card settled, or cash
   * confirmed by BOTH the customer and the caregiver. Tunable with the
   * visit.requirePaymentBeforeComplete setting (0 turns the check off).
   */
  private async assertPaymentVerified(visitId: string): Promise<void> {
    if ((await this.config.getNumber('visit.requirePaymentBeforeComplete')) === 0) {
      return;
    }
    const payments = await this.prisma.payment.findMany({
      where: { visitId, status: { in: [PaymentStatus.PAID, PaymentStatus.PENDING] } },
      select: { status: true, method: true, customerConfirmedAt: true, caregiverConfirmedAt: true },
    });
    if (payments.some((p) => p.status === PaymentStatus.PAID)) {
      return;
    }
    const pending = payments[0];
    let reason: string;
    if (!pending) {
      reason = 'no payment has been made for this visit yet';
    } else if (pending.method !== PaymentMethod.CASH) {
      reason = 'the card payment has not been completed yet';
    } else if (!pending.customerConfirmedAt && !pending.caregiverConfirmedAt) {
      reason = 'neither the customer nor the caregiver has confirmed the cash payment';
    } else if (!pending.customerConfirmedAt) {
      reason = 'the customer has not confirmed handing over the cash';
    } else {
      reason = 'the caregiver has not confirmed receiving the cash';
    }
    throw new BadRequestException(
      `The visit cannot be completed until payment is verified by both sides: ${reason}`,
    );
  }

  /** FR-CG8: submit the visit note; CHECKED_OUT -> COMPLETED. */
  async submitNote(user: AuthUser, id: string, dto: VisitNoteDto) {
    const visit = await this.loadForCaregiver(user, id);
    const caregiverId = await this.caregiverProfileId(user);
    if (visit.note) {
      throw new BadRequestException('A note has already been submitted for this visit');
    }
    await this.assertPaymentVerified(id);
    // Create the VisitNote before/within the COMPLETED transition check so a transient failure
    // never leaves the visit COMPLETED with no note; if transition succeeds, note is persisted.
    await this.prisma.visitNote.create({
      data: { visitId: id, caregiverId, summary: dto.summary },
    });
    try {
      const updated = await this.runCaregiverTransition(user, id, VisitStatus.COMPLETED, {});
      await this.audit.log({
        actorId: user.sub,
        action: 'visit.note.submitted',
        entityType: 'Visit',
        entityId: id,
      });
      return omitCustomerPhone(await this.loadForCaregiver(user, updated.id));
    } catch (err) {
      await this.prisma.visitNote.deleteMany({ where: { visitId: id } }).catch(() => undefined);
      throw err;
    }
  }

  private async runCaregiverTransition(
    user: AuthUser,
    id: string,
    to: VisitStatus,
    extra: Prisma.VisitUpdateInput,
  ) {
    await this.loadForCaregiver(user, id);
    return this.transition(user, id, to, extra);
  }
}

@ApiTags('Caregiver - Visits')
@ApiBearerAuth()
@Roles(UserRole.CAREGIVER)
@Controller('caregiver/visits')
export class CaregiverVisitsController {
  constructor(private readonly visits: VisitsService) { }

  @Get()
  @ApiOperation({
    summary: 'List caregiver visits',
    description: 'Lists all visits scheduled for the authenticated caregiver with status and date filtering.',
  })
  list(@CurrentUser() user: AuthUser, @Query() query: ListVisitsQueryDto) {
    return this.visits.listCaregiver(user, query);
  }

  @Get(':id')
  @ApiOperation({
    summary: 'Get visit details',
    description: 'Retrieves visit details including decrypted patient medical context, address, and status history.',
  })
  get(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.visits.getCaregiver(user, id);
  }

  @Post(':id/en-route')
  @ApiOperation({
    summary: 'Mark caregiver en route',
    description: 'Notifies customer that the caregiver is on the way to the visit address.',
  })
  enRoute(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.visits.enRoute(user, id);
  }

  @Post(':id/location')
  @ApiOperation({
    summary: 'Push a live GPS fix while en route',
    description: 'Caregiver app posts its current position roughly every 10-15s while the visit is EN_ROUTE; relayed live to the customer and briefly cached for reconnects. Rejected once the visit is no longer EN_ROUTE.',
  })
  updateLocation(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateVisitLocationDto,
  ) {
    return this.visits.updateLocation(user, id, dto);
  }

  @Throttle({ default: { ttl: 60_000, limit: 5 } })
  @Post(':id/check-in-otp')
  @ApiOperation({
    summary: 'Request OTP check-in code',
    description: 'Generates and sends a 6-digit arrival verification OTP to the customer.',
  })
  requestCheckInOtp(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.visits.requestCheckInOtp(user, id);
  }

  @Throttle({ default: { ttl: 60_000, limit: 15 } })
  @Post(':id/check-in')
  @ApiOperation({
    summary: 'Caregiver check-in',
    description: 'Verifies caregiver arrival using GPS coordinates (within the configured radius of the visit address) or a customer-provided OTP. The visit must be EN_ROUTE.',
  })
  checkIn(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CheckInDto,
  ) {
    return this.visits.checkIn(user, id, dto);
  }

  @Post(':id/check-out')
  @ApiOperation({
    summary: 'Caregiver check-out',
    description: 'Records departure time and coordinates from the patient location. GPS check-out must be within the configured radius of the visit address; method OTP requires a code issued via POST /caregiver/visits/{id}/check-in-otp.',
  })
  checkOut(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CheckInDto,
  ) {
    return this.visits.checkOut(user, id, dto);
  }

  @Post(':id/note')
  @ApiOperation({
    summary: 'Submit clinical visit note',
    description: 'Submits visit notes and moves visit status to COMPLETED.',
  })
  note(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: VisitNoteDto,
  ) {
    return this.visits.submitNote(user, id, dto);
  }
}

@ApiTags('Customer - Visits')
@ApiBearerAuth()
@Roles(UserRole.CUSTOMER, UserRole.ADMIN)
@Controller('customer/visits')
export class CustomerVisitsController {
  constructor(private readonly visits: VisitsService) { }

  @Get(':id')
  @ApiOperation({
    summary: 'Track visit progress',
    description: 'Customer tracks real-time visit status (Requested -> Confirmed -> EnRoute -> CheckedIn -> Completed).',
  })
  get(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.visits.getCustomer(user, id);
  }

  @Get(':id/location')
  @ApiOperation({
    summary: 'Last-known caregiver location',
    description: "Last GPS fix cached while the caregiver is EN_ROUTE (plus an ETA estimate), so a reconnecting client gets the live map's current state immediately. Null once the caregiver has checked in or no fix has arrived yet.",
  })
  getLocation(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.visits.getLocation(user, id);
  }
}

@Module({
  imports: [NotificationsModule, PlatformConfigModule, CaregiversModule, EmailModule, WhatsAppModule],
  controllers: [CaregiverVisitsController, CustomerVisitsController],
  providers: [VisitsService, SmsService],
  exports: [VisitsService],
})
export class VisitsModule { }
