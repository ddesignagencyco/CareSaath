import {
  BadRequestException,
  ConflictException,
  Controller,
  Delete,
  Get,
  Injectable,
  Logger,
  Module,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Body,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import {
  BookingStatus,
  BookingType,
  CareOfferStatus,
  CareRequestStatus,
  PaymentStatus,
  Prisma,
  Specialty,
  UserRole,
  VerificationStatus,
  VisitStatus,
} from '../generated/prisma/client.js';
import type { AuthUser } from '../common/decorators/current-user.decorator.js';
import { CurrentUser } from '../common/decorators/current-user.decorator.js';
import { Roles } from '../common/decorators/roles.decorator.js';
import { PrismaService } from '../common/prisma/prisma.service.js';
import { AuditService } from '../common/audit/audit.module.js';
import { StorageService } from '../common/storage/storage.module.js';
import { PlatformConfigModule, ConfigService } from '../config/platform-config.module.js';
import { NotificationsModule, NotificationsService } from '../notifications/notifications.module.js';
import { RealtimeEvents, RealtimeService } from '../realtime/realtime.service.js';
import { distanceMeters } from '../common/geo.js';
import {
  currentPakistanSlot,
  expandScheduleOccurrences,
  imminentConfirmedVisitWhere,
  pakistanDateAndHhmm,
  toDateOnlyUtc,
} from '../common/pakistan-time.js';
import { resolveCaregiverBadge } from '../caregivers/badge.js';

/** Expanding radar rings: starts at 0–5 km and steps up every 2 minutes (5 → 10 → 15 → 50 km global). */
export const RADIUS_TIERS_METERS = [5_000, 10_000, 15_000, 50_000] as const;
const TIER_STEP_SECONDS = 120;
const REQUEST_TTL_MS = 10 * 60_000;
const OFFER_TTL_MS = 90_000;
const SWEEP_INTERVAL_MS = 10_000;

const ACTIVE_VISIT_STATUSES: VisitStatus[] = [
  VisitStatus.EN_ROUTE,
  VisitStatus.CHECKED_IN,
  VisitStatus.IN_PROGRESS,
  VisitStatus.CHECKED_OUT,
];

const COMMITTED_VISIT_STATUSES: VisitStatus[] = [
  VisitStatus.CONFIRMED,
  VisitStatus.EN_ROUTE,
  VisitStatus.CHECKED_IN,
  VisitStatus.IN_PROGRESS,
  VisitStatus.CHECKED_OUT,
];

const FINISHED_VISIT_STATUSES: VisitStatus[] = [
  VisitStatus.COMPLETED,
  VisitStatus.CANCELLED,
  VisitStatus.DECLINED,
];

const COUNTER_WINDOW_RATIO = 0.65;

export function effectiveCaregiverMin(cg: {
  ratePerVisit?: number | null;
  minRatePerVisit?: number | null;
}): number {
  return cg.minRatePerVisit ?? cg.ratePerVisit ?? 0;
}

export function isRateWithinCounterWindow(customerOfferedRate: number, cgMinRate: number): boolean {
  if (cgMinRate <= 0) return true;
  return customerOfferedRate >= Math.round(cgMinRate * COUNTER_WINDOW_RATIO);
}

export function radiusForElapsedSeconds(elapsedSeconds: number, maxRadiusMeters = 50_000): number {
  const idx = Math.min(
    RADIUS_TIERS_METERS.length - 1,
    Math.max(0, Math.floor(elapsedSeconds / TIER_STEP_SECONDS)),
  );
  return Math.min(maxRadiusMeters, RADIUS_TIERS_METERS[idx]!);
}

export class CreateCareRequestDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  patientId!: string;

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  addressId!: string;

  @ApiProperty({ enum: Specialty })
  @IsEnum(Specialty)
  specialty!: Specialty;

  @ApiProperty({ example: 250000, description: 'Customer offered fare per visit in paisa (e.g. 250000 = Rs 2,500)' })
  @Type(() => Number)
  @IsInt()
  @Min(1000)
  @Max(50_000_000)
  offeredRate!: number;

  @ApiPropertyOptional({ default: true, description: 'true = urgent visit right now; false = scheduled date/time or regular recurring plan' })
  @IsOptional()
  @IsBoolean()
  isUrgent?: boolean;

  @ApiPropertyOptional({ enum: BookingType, default: BookingType.SINGLE })
  @IsOptional()
  @IsEnum(BookingType)
  bookingType?: BookingType;

  @ApiPropertyOptional({ example: '2026-12-05', description: 'YYYY-MM-DD start date (required when isUrgent=false)' })
  @IsOptional()
  @IsDateString()
  startDate?: string;

  @ApiPropertyOptional({ example: '2026-12-20', description: 'YYYY-MM-DD end date (for RECURRING plans)' })
  @IsOptional()
  @IsDateString()
  endDate?: string;

  @ApiPropertyOptional({ example: '10:00', description: 'HH:mm window start (required when isUrgent=false)' })
  @IsOptional()
  @IsString()
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/)
  timeWindowStart?: string;

  @ApiPropertyOptional({ example: '12:00', description: 'HH:mm window end (required when isUrgent=false)' })
  @IsOptional()
  @IsString()
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/)
  timeWindowEnd?: string;

  @ApiPropertyOptional({ example: [1, 3, 5], description: 'ISO weekdays 1=Mon..7=Sun for RECURRING plans' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(7)
  @IsInt({ each: true })
  @Min(1, { each: true })
  @Max(7, { each: true })
  recurrenceDays?: number[];

  @ApiPropertyOptional({ maxLength: 500 })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

interface ResolvedCareSchedule {
  isUrgent: boolean;
  bookingType: BookingType;
  startDate: Date;
  endDate: Date;
  timeWindowStart: string;
  timeWindowEnd: string;
  recurrenceDays: number[];
  occurrences: Date[];
}

function resolveCareSchedule(
  input: {
    isUrgent?: boolean;
    bookingType?: BookingType;
    startDate?: Date | string | null;
    endDate?: Date | string | null;
    timeWindowStart?: string | null;
    timeWindowEnd?: string | null;
    recurrenceDays?: number[] | null;
  },
  now: Date,
  validateFuture: boolean,
): ResolvedCareSchedule {
  const isUrgent = input.isUrgent !== false;
  if (isUrgent) {
    const slot = currentPakistanSlot(now, 120);
    return {
      isUrgent: true,
      bookingType: BookingType.SINGLE,
      startDate: slot.date,
      endDate: slot.date,
      timeWindowStart: slot.timeWindowStart,
      timeWindowEnd: slot.timeWindowEnd,
      recurrenceDays: [],
      occurrences: [slot.date],
    };
  }

  const bookingType = input.bookingType ?? BookingType.SINGLE;
  const startRaw =
    input.startDate instanceof Date
      ? input.startDate.toISOString().slice(0, 10)
      : input.startDate?.slice(0, 10);
  const endRaw =
    input.endDate instanceof Date
      ? input.endDate.toISOString().slice(0, 10)
      : (input.endDate?.slice(0, 10) ?? startRaw);
  const timeWindowStart = input.timeWindowStart ?? '';
  const timeWindowEnd = input.timeWindowEnd ?? '';
  const recurrenceDays = Array.from(new Set(input.recurrenceDays ?? [])).sort((a, b) => a - b);

  if (!startRaw || !endRaw || !timeWindowStart || !timeWindowEnd) {
    throw new BadRequestException('Scheduled and regular requests require date and time window');
  }
  if (timeWindowStart >= timeWindowEnd) {
    throw new BadRequestException('timeWindowStart must be before timeWindowEnd');
  }
  const startDate = toDateOnlyUtc(startRaw);
  const endDate = toDateOnlyUtc(endRaw);
  if (endDate < startDate) {
    throw new BadRequestException('endDate must be on or after startDate');
  }
  if (validateFuture) {
    const pktNow = pakistanDateAndHhmm(now);
    if (startDate < pktNow.date) {
      throw new BadRequestException('Selected visit date cannot be in the past');
    }
    if (startDate.getTime() === pktNow.date.getTime() && timeWindowEnd <= pktNow.hhmm) {
      throw new BadRequestException('Selected visit time window has already passed');
    }
  }
  if (bookingType === BookingType.RECURRING && recurrenceDays.length === 0) {
    throw new BadRequestException('Select at least one weekday for a regular care plan');
  }

  const occurrences = expandScheduleOccurrences(
    startDate,
    bookingType === BookingType.SINGLE ? startDate : endDate,
    bookingType,
    recurrenceDays,
  );
  if (occurrences.length === 0) {
    throw new BadRequestException('The selected date range and weekdays produce no visits');
  }
  if (occurrences.length > 120) {
    throw new BadRequestException('Regular plans support up to 120 visits per request');
  }

  return {
    isUrgent: false,
    bookingType,
    startDate,
    endDate: bookingType === BookingType.SINGLE ? startDate : endDate,
    timeWindowStart,
    timeWindowEnd,
    recurrenceDays: bookingType === BookingType.RECURRING ? recurrenceDays : [],
    occurrences,
  };
}

export class BoostCareRequestRateDto {
  @ApiProperty({ example: 300000 })
  @Type(() => Number)
  @IsInt()
  @Min(1000)
  @Max(50_000_000)
  offeredRate!: number;
}

export class SubmitCareOfferDto {
  @ApiPropertyOptional({ example: 280000, description: 'Omit to match the customer offered fare directly (paisa).' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1000)
  @Max(50_000_000)
  offeredRate?: number;

  @ApiPropertyOptional({ maxLength: 200 })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  note?: string;
}

@Injectable()
export class CareRequestsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CareRequestsService.name);
  private timer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly storage: StorageService,
    private readonly config: ConfigService,
    private readonly notifications: NotificationsService,
    @Optional() private readonly realtime?: RealtimeService,
  ) {}

  onModuleInit(): void {
    if (process.env['NODE_ENV'] === 'test' || process.env['VITEST']) return;
    this.timer = setInterval(() => {
      this.runSweep().catch((err) => this.logger.warn(`Radar sweep failed: ${err?.message ?? err}`));
    }, SWEEP_INTERVAL_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async caregiverProfileForUser(userId: string) {
    const profile = await this.prisma.caregiverProfile.findUnique({
      where: { userId },
      include: { commissionRate: true, user: { select: { id: true, fullName: true } } },
    });
    if (!profile) throw new NotFoundException('Caregiver profile not found');
    return profile;
  }

  private async photoUrlFor(photoKey: string | null | undefined): Promise<string | null> {
    if (!photoKey) return null;
    try {
      return await this.storage.presignedGet(photoKey);
    } catch {
      return null;
    }
  }

  private occurrencesForRequest(
    req: {
      isUrgent?: boolean;
      bookingType?: BookingType;
      startDate?: Date | string | null;
      endDate?: Date | string | null;
      timeWindowStart?: string | null;
      timeWindowEnd?: string | null;
      recurrenceDays?: number[] | null;
    },
    now = new Date(),
  ): ResolvedCareSchedule {
    return resolveCareSchedule(req, now, false);
  }

  /**
   * Online verified caregivers eligible for a broadcast:
   * - Always requires APPROVED + ACTIVE + fresh live GPS fix + within budget counter window.
   * - Urgent requests additionally require `acceptingImmediate: true` and no active/imminent visit.
   * - Scheduled / Regular requests reach ALL online verified caregivers whose calendar is free on those dates/times.
   */
  private async findEligibleOnlineCaregivers(params: {
    lat: number;
    lng: number;
    city: string;
    specialty: Specialty;
    radiusMeters: number;
    offeredRate?: number;
    minDistanceMeters?: number;
    isUrgent?: boolean;
    occurrences?: Date[];
    timeWindowStart?: string | null;
    timeWindowEnd?: string | null;
    now?: Date;
  }) {
    const now = params.now ?? new Date();
    const isUrgent = params.isUrgent !== false;
    const [maxAgeMinutes, speedKmh, lockMinutes] = await Promise.all([
      this.config.getNumber('caregiver.availableNowMaxFixAgeMinutes').catch(() => 10),
      this.config.getNumber('booking.immediateAvgSpeedKmh').catch(() => 30),
      this.config.getNumber('booking.immediateLockBeforeConfirmedMinutes').catch(() => 45),
    ]);
    const imminentWhere = isUrgent ? imminentConfirmedVisitWhere(now, lockMinutes) : null;
    const scheduleOverlapWhere: Prisma.BookingListRelationFilter | null =
      !isUrgent && params.occurrences?.length && params.timeWindowStart && params.timeWindowEnd
        ? {
            none: {
              visits: {
                some: {
                  status: { in: COMMITTED_VISIT_STATUSES },
                  scheduledDate: { in: params.occurrences },
                  timeWindowStart: { lt: params.timeWindowEnd },
                  timeWindowEnd: { gt: params.timeWindowStart },
                },
              },
            },
          }
        : null;
    const candidates = await this.prisma.caregiverProfile.findMany({
      where: {
        verificationStatus: VerificationStatus.APPROVED,
        user: { status: 'ACTIVE' },
        ...(isUrgent ? { acceptingImmediate: true } : {}),
        specialty: params.specialty,
        locationUpdatedAt: { gte: new Date(now.getTime() - maxAgeMinutes * 60_000) },
        currentLat: { not: null },
        currentLng: { not: null },
        ...(isUrgent
          ? {
              bookings: {
                none: {
                  visits: {
                    some: imminentWhere
                      ? { OR: [{ status: { in: ACTIVE_VISIT_STATUSES } }, imminentWhere] }
                      : { status: { in: ACTIVE_VISIT_STATUSES } },
                  },
                },
              },
            }
          : scheduleOverlapWhere
            ? { bookings: scheduleOverlapWhere }
            : {}),
      },
      select: {
        id: true,
        userId: true,
        specialty: true,
        ratePerVisit: true,
        minRatePerVisit: true,
        maxRatePerVisit: true,
        serviceArea: true,
        currentLat: true,
        currentLng: true,
      },
    });

    const metersPerMinute = (Math.max(speedKmh, 1) * 1000) / 60;
    const isGlobalTier = params.radiusMeters >= RADIUS_TIERS_METERS[RADIUS_TIERS_METERS.length - 1]!;
    return candidates
      .map((c) => {
        const dMeters = Math.round(distanceMeters(params.lat, params.lng, Number(c.currentLat), Number(c.currentLng)));
        const cities = (c.serviceArea as { cities?: string[] } | null)?.cities ?? [];
        const coversCity = cities.length === 0 || cities.includes(params.city);
        return {
          ...c,
          distanceMeters: dMeters,
          etaMinutes: Math.max(1, Math.ceil(dMeters / metersPerMinute)),
          coversCity,
        };
      })
      .filter((c) => {
        if (
          params.offeredRate !== undefined &&
          !isRateWithinCounterWindow(params.offeredRate, effectiveCaregiverMin(c))
        ) {
          return false;
        }
        const withinFloor = params.minDistanceMeters ? c.distanceMeters > params.minDistanceMeters : true;
        if (!withinFloor) return false;
        if (isGlobalTier) return c.distanceMeters <= params.radiusMeters || c.coversCity;
        return c.distanceMeters <= params.radiusMeters;
      })
      .sort((a, b) => a.distanceMeters - b.distanceMeters);
  }

  private async notifyReachedCaregivers(
    request: {
      id: string;
      specialty: Specialty;
      offeredRate: number;
      isUrgent?: boolean;
      bookingType?: BookingType;
      city: string;
      notes: string | null;
      currentRadiusMeters: number;
      expiresAt: Date;
    },
    caregivers: Array<{ userId: string; distanceMeters: number; etaMinutes: number }>,
  ): Promise<void> {
    if (caregivers.length === 0) return;
    const userIds = caregivers.map((c) => c.userId);
    this.realtime?.emit({ users: userIds }, RealtimeEvents.careRequestNew, {
      requestId: request.id,
      specialty: request.specialty,
      offeredRate: request.offeredRate,
      isUrgent: request.isUrgent !== false,
      bookingType: request.bookingType ?? BookingType.SINGLE,
      city: request.city,
      currentRadiusMeters: request.currentRadiusMeters,
      expiresAt: request.expiresAt,
    });
    const kindLabel =
      request.isUrgent === false
        ? request.bookingType === BookingType.RECURRING
          ? 'regular plan'
          : 'scheduled'
        : 'urgent';
    const titlePrefix =
      request.isUrgent === false
        ? request.bookingType === BookingType.RECURRING
          ? 'New regular care plan nearby'
          : 'New scheduled care request nearby'
        : 'New urgent care request nearby';
    await Promise.all(
      caregivers.map((cg) =>
        this.notifications
          .notify({
            userId: cg.userId,
            event: 'care_request.new',
            title: titlePrefix,
            payload: {
              careRequestId: request.id,
              specialty: request.specialty,
              offeredRate: request.offeredRate,
              distanceMeters: cg.distanceMeters,
              etaMinutes: cg.etaMinutes,
              isUrgent: request.isUrgent !== false,
            },
            message: `New ${kindLabel} ${request.specialty.replace(/_/g, ' ').toLowerCase()} request ${(cg.distanceMeters / 1000).toFixed(1)} km away (~${cg.etaMinutes} min) offering Rs ${Math.round(request.offeredRate / 100)}.`,
          })
          .catch(() => undefined),
      ),
    );
  }

  private async formatCustomerRequest(req: {
    id: string;
    customerId: string;
    patientId: string;
    addressId: string;
    specialty: Specialty;
    offeredRate: number;
    isUrgent?: boolean;
    bookingType?: BookingType;
    startDate?: Date | string | null;
    endDate?: Date | string | null;
    timeWindowStart?: string | null;
    timeWindowEnd?: string | null;
    recurrenceDays?: number[] | null;
    notes: string | null;
    lat: Prisma.Decimal | number;
    lng: Prisma.Decimal | number;
    city: string;
    currentRadiusMeters: number;
    maxRadiusMeters: number;
    status: CareRequestStatus;
    acceptedOfferId: string | null;
    bookingId: string | null;
    expiresAt: Date;
    createdAt: Date;
    patient?: { id: string; name: string } | null;
    address?: { id: string; label: string | null; addressLine: string; city: string } | null;
    offers?: Array<{
      id: string;
      caregiverId: string;
      offeredRate: number;
      etaMinutes: number;
      distanceMeters: number;
      note: string | null;
      status: CareOfferStatus;
      expiresAt: Date;
      createdAt: Date;
      caregiver: {
        id: string;
        specialty: Specialty;
        experienceYears: number | null;
        ratingAverage: Prisma.Decimal | number;
        ratingCount: number;
        photoKey: string | null;
        badgeOverride: unknown;
        user: { fullName: string; photoKey?: string | null };
      };
    }>;
  }) {
    const offers = await Promise.all(
      (req.offers ?? [])
        .filter((o) => o.status === CareOfferStatus.PENDING || o.status === CareOfferStatus.ACCEPTED)
        .map(async (o) => {
          const photoUrl = await this.photoUrlFor(o.caregiver.photoKey ?? o.caregiver.user.photoKey);
          return {
            id: o.id,
            caregiverId: o.caregiverId,
            offeredRate: o.offeredRate,
            etaMinutes: o.etaMinutes,
            distanceMeters: o.distanceMeters,
            note: o.note,
            status: o.status,
            expiresAt: o.expiresAt,
            createdAt: o.createdAt,
            caregiver: {
              id: o.caregiver.id,
              fullName: o.caregiver.user.fullName,
              specialty: o.caregiver.specialty,
              experienceYears: o.caregiver.experienceYears,
              ratingAverage: o.caregiver.ratingAverage,
              ratingCount: o.caregiver.ratingCount,
              photoUrl,
              badge: resolveCaregiverBadge(o.caregiver.badgeOverride as never, {
                experienceYears: o.caregiver.experienceYears,
                ratingAverage: o.caregiver.ratingAverage,
                ratingCount: o.caregiver.ratingCount,
                completedVisits: 0,
              }),
            },
          };
        }),
    );

    const schedule =
      req.isUrgent === false && req.startDate && req.timeWindowStart && req.timeWindowEnd
        ? this.occurrencesForRequest(req)
        : null;

    return {
      id: req.id,
      customerId: req.customerId,
      patientId: req.patientId,
      addressId: req.addressId,
      specialty: req.specialty,
      offeredRate: req.offeredRate,
      isUrgent: req.isUrgent !== false,
      bookingType: req.bookingType ?? BookingType.SINGLE,
      startDate: schedule ? schedule.startDate.toISOString().slice(0, 10) : null,
      endDate: schedule ? schedule.endDate.toISOString().slice(0, 10) : null,
      timeWindowStart: schedule ? schedule.timeWindowStart : null,
      timeWindowEnd: schedule ? schedule.timeWindowEnd : null,
      recurrenceDays: schedule ? schedule.recurrenceDays : [],
      visitCount: schedule ? schedule.occurrences.length : 1,
      notes: req.notes,
      lat: Number(req.lat),
      lng: Number(req.lng),
      city: req.city,
      currentRadiusMeters: req.currentRadiusMeters,
      maxRadiusMeters: req.maxRadiusMeters,
      status: req.status,
      acceptedOfferId: req.acceptedOfferId,
      bookingId: req.bookingId,
      expiresAt: req.expiresAt,
      createdAt: req.createdAt,
      patient: req.patient ?? null,
      address: req.address ?? null,
      offers,
    };
  }

  /** Advance expanding radius or expire stale OPEN requests cleanly. */
  private async syncOpenRequestState(
    req: {
      id: string;
      status: CareRequestStatus;
      expiresAt: Date;
      createdAt: Date;
      currentRadiusMeters: number;
      maxRadiusMeters: number;
      lat: Prisma.Decimal | number;
      lng: Prisma.Decimal | number;
      city: string;
      specialty: Specialty;
      offeredRate: number;
      isUrgent?: boolean;
      bookingType?: BookingType;
      startDate?: Date | null;
      endDate?: Date | null;
      timeWindowStart?: string | null;
      timeWindowEnd?: string | null;
      recurrenceDays?: number[];
      notes: string | null;
    },
    now = new Date(),
  ): Promise<number> {
    if (req.status !== CareRequestStatus.OPEN) return req.currentRadiusMeters;
    if (req.expiresAt.getTime() <= now.getTime()) {
      const closed = await this.prisma.careRequest.updateMany({
        where: { id: req.id, status: CareRequestStatus.OPEN },
        data: { status: CareRequestStatus.EXPIRED },
      });
      if (closed.count > 0) {
        await this.prisma.careOffer.updateMany({
          where: { requestId: req.id, status: CareOfferStatus.PENDING },
          data: { status: CareOfferStatus.EXPIRED },
        });
        this.realtime?.emit({ roles: [UserRole.CAREGIVER] }, RealtimeEvents.careRequestClosed, {
          requestId: req.id,
          status: CareRequestStatus.EXPIRED,
        });
      }
      return req.currentRadiusMeters;
    }

    const elapsedSec = Math.max(0, Math.floor((now.getTime() - req.createdAt.getTime()) / 1000));
    const targetRadius = radiusForElapsedSeconds(elapsedSec, req.maxRadiusMeters);
    if (targetRadius > req.currentRadiusMeters) {
      const upgraded = await this.prisma.careRequest.updateMany({
        where: { id: req.id, status: CareRequestStatus.OPEN, currentRadiusMeters: { lt: targetRadius } },
        data: { currentRadiusMeters: targetRadius },
      });
      if (upgraded.count > 0) {
        const schedule = req.isUrgent === false ? this.occurrencesForRequest(req, now) : null;
        const newlyReached = await this.findEligibleOnlineCaregivers({
          lat: Number(req.lat),
          lng: Number(req.lng),
          city: req.city,
          specialty: req.specialty,
          radiusMeters: targetRadius,
          offeredRate: req.offeredRate,
          minDistanceMeters: req.currentRadiusMeters,
          isUrgent: req.isUrgent,
          occurrences: schedule?.occurrences,
          timeWindowStart: schedule?.timeWindowStart,
          timeWindowEnd: schedule?.timeWindowEnd,
          now,
        });
        await this.notifyReachedCaregivers(
          { ...req, currentRadiusMeters: targetRadius },
          newlyReached,
        );
        return targetRadius;
      }
    }
    return req.currentRadiusMeters;
  }

  /** Periodic background sweep: expand active requests & expire stale requests/offers. */
  async runSweep(now = new Date()): Promise<{ expanded: number; expired: number }> {
    let expanded = 0;
    let expired = 0;
    const open = await this.prisma.careRequest.findMany({
      where: { status: CareRequestStatus.OPEN },
      take: 100,
    });
    for (const r of open) {
      const prevRadius = r.currentRadiusMeters;
      const nextRadius = await this.syncOpenRequestState(r, now);
      if (r.expiresAt.getTime() <= now.getTime()) expired++;
      else if (nextRadius > prevRadius) expanded++;
    }
    await this.prisma.careOffer.updateMany({
      where: { status: CareOfferStatus.PENDING, expiresAt: { lte: now } },
      data: { status: CareOfferStatus.EXPIRED },
    });
    return { expanded, expired };
  }

  /** Compute real min/max/suggested fee bounds and chips from approved caregivers for a specialty (in paisa). */
  async getFeeGuide(specialty: Specialty, city?: string) {
    const baseWhere = {
      verificationStatus: VerificationStatus.APPROVED,
      user: { status: 'ACTIVE' as const },
      specialty,
    };
    let rows = city
      ? (await this.prisma.caregiverProfile.findMany({
          where: { ...baseWhere, serviceArea: { path: ['cities'], array_contains: [city] } },
          select: { ratePerVisit: true, minRatePerVisit: true, maxRatePerVisit: true },
        })) ?? []
      : [];
    if (!Array.isArray(rows) || rows.length === 0) {
      rows =
        (await this.prisma.caregiverProfile.findMany({
          where: baseWhere,
          select: { ratePerVisit: true, minRatePerVisit: true, maxRatePerVisit: true },
        })) ?? [];
    }
    const numericRows = (Array.isArray(rows) ? rows : []).filter(
      (r) => typeof (r.minRatePerVisit ?? r.ratePerVisit) === 'number' && Number.isFinite(r.minRatePerVisit ?? r.ratePerVisit),
    );
    if (numericRows.length === 0) {
      return {
        specialty,
        minRate: 100_000,
        maxRate: 500_000,
        suggestedRate: 200_000,
        presets: [100_000, 200_000, 300_000, 500_000],
        caregiverCount: 0,
        rateBands: [] as Array<{ min: number; max: number }>,
      };
    }

    const rateBands = numericRows.map((r) => ({
      min: r.minRatePerVisit ?? r.ratePerVisit,
      max: r.maxRatePerVisit ?? r.ratePerVisit,
    }));
    const mins = rateBands.map((b) => b.min);
    const maxs = rateBands.map((b) => b.max);
    const rates = numericRows.map((r) => r.ratePerVisit).sort((a, b) => a - b);
    const minRate = Math.min(...mins);
    const maxRate = Math.max(minRate, ...maxs);
    const suggestedRate = rates[Math.floor(rates.length / 2)]!;

    const rawSteps =
      maxRate > minRate
        ? [
            minRate,
            Math.round((minRate + (maxRate - minRate) * 0.35) / 5000) * 5000,
            suggestedRate,
            maxRate,
          ]
        : [minRate];
    const presets = Array.from(
      new Set(rawSteps.map((v) => Math.max(minRate, Math.min(maxRate, v)))),
    ).sort((a, b) => a - b);

    return {
      specialty,
      minRate,
      maxRate,
      suggestedRate,
      presets,
      caregiverCount: numericRows.length,
      rateBands,
    };
  }

  async createCustomerRequest(user: AuthUser, dto: CreateCareRequestDto) {
    const [patient, address] = await Promise.all([
      this.prisma.patientProfile.findFirst({ where: { id: dto.patientId, ownerUserId: user.sub } }),
      this.prisma.address.findFirst({ where: { id: dto.addressId, userId: user.sub } }),
    ]);
    if (!patient) throw new NotFoundException('Patient profile not found');
    if (!address) throw new NotFoundException('Address not found');

    const feeGuide = await this.getFeeGuide(dto.specialty, address.city);
    if (feeGuide.caregiverCount > 0 && dto.offeredRate < feeGuide.minRate) {
      throw new BadRequestException(
        `Offered fee cannot be less than the minimum caregiver fee (Rs ${Math.round(feeGuide.minRate / 100)})`,
      );
    }

    const now = new Date();
    const schedule = resolveCareSchedule(dto, now, true);
    const expiresAt = new Date(now.getTime() + REQUEST_TTL_MS);

    const request = await this.prisma.$transaction(async (tx) => {
      if (typeof (tx as { $executeRaw?: unknown }).$executeRaw === 'function') {
        await (tx as { $executeRaw: (q: TemplateStringsArray, ...v: unknown[]) => Promise<unknown> })
          .$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`cust:${user.sub}`}))`;
      }
      const db = typeof (tx.visit as { findFirst?: unknown } | undefined)?.findFirst === 'function' ? tx : this.prisma;

      const unpaid = db.payment?.findFirst
        ? await db.payment.findFirst({
            where: {
              status: { in: ['PENDING', 'FAILED'] },
              visit: {
                status: { in: [VisitStatus.CHECKED_OUT, VisitStatus.COMPLETED] },
                booking: { customerId: user.sub },
                payments: { none: { status: PaymentStatus.PAID } },
              },
            },
            select: { visitId: true },
          })
        : null;
      const unpaidWithoutRow =
        !unpaid && typeof (db.visit as { findMany?: unknown } | undefined)?.findMany === 'function'
          ? await Promise.resolve(
              db.visit.findMany({
                where: {
                  status: { in: [VisitStatus.CHECKED_OUT, VisitStatus.COMPLETED] },
                  booking: { customerId: user.sub },
                  payments: { none: { status: PaymentStatus.PAID } },
                },
                take: 1,
                select: { id: true },
              }),
            )
              .then((rows) => rows?.[0])
              .catch(() => null)
          : null;
      if (unpaid || unpaidWithoutRow) {
        throw new ConflictException({
          message: 'You have an unpaid visit balance. Complete payment before requesting care.',
          code: 'UNPAID_VISIT_PENDING',
          details: { visitId: unpaid?.visitId ?? unpaidWithoutRow?.id },
        });
      }

      // A customer with an active visit waiting at checkout/in-progress cannot request additional care (even scheduled).
      const activeCheckoutOrLive = await db.visit.findFirst({
        where: {
          status: schedule.isUrgent ? { in: ACTIVE_VISIT_STATUSES } : { in: [VisitStatus.CHECKED_OUT] },
          booking: { customerId: user.sub },
        },
        select: { id: true },
      });
      if (activeCheckoutOrLive) {
        throw new ConflictException({
          message: 'Complete your ongoing visit before requesting another caregiver.',
          code: 'LIVE_VISIT_IN_PROGRESS',
          details: { visitId: activeCheckoutOrLive.id },
        });
      }

      const openReq = await tx.careRequest.findFirst({
        where: { customerId: user.sub, status: CareRequestStatus.OPEN, expiresAt: { gt: now } },
        select: { id: true },
      });
      if (openReq) {
        throw new ConflictException({
          message: 'You already have an active live broadcast running.',
          code: 'OPEN_CARE_REQUEST_EXISTS',
          details: { careRequestId: openReq.id },
        });
      }

      // Single open booking (non-recurring) still must not compete with an urgent broadcast.
      if (schedule.isUrgent) {
        const blockingBooking = await db.booking.findFirst({
          where: {
            customerId: user.sub,
            OR: [
              { status: BookingStatus.REQUESTED },
              {
                status: BookingStatus.CONFIRMED,
                type: { not: BookingType.RECURRING },
                OR: [
                  { visits: { none: {} } },
                  { visits: { some: { status: { notIn: FINISHED_VISIT_STATUSES } } } },
                ],
              },
            ],
          },
          select: { id: true, status: true, serviceType: true },
        });
        if (blockingBooking) {
          throw new ConflictException({
            message: 'You already have an open single booking. Cancel it before broadcasting an urgent request.',
            code: 'REPLACEABLE_BOOKING_EXISTS',
            details: { existingBooking: blockingBooking },
          });
        }
      }

      // Any scheduled/regular/urgent plan can coexist as long as the exact visit slots don't overlap.
      const overlap = await db.visit.findFirst({
        where: {
          status: { in: [VisitStatus.REQUESTED, ...COMMITTED_VISIT_STATUSES] },
          booking: { customerId: user.sub, status: { in: [BookingStatus.REQUESTED, BookingStatus.CONFIRMED] } },
          scheduledDate: schedule.occurrences.length > 1 ? { in: schedule.occurrences } : schedule.occurrences[0]!,
          timeWindowStart: { lt: schedule.timeWindowEnd },
          timeWindowEnd: { gt: schedule.timeWindowStart },
        },
        select: { id: true },
      });
      if (overlap) {
        throw new ConflictException({
          message: 'You already have a visit scheduled during that date and time window.',
          code: 'CUSTOMER_SCHEDULE_OVERLAP',
          details: { visitId: overlap.id },
        });
      }

      return tx.careRequest.create({
        data: {
          customerId: user.sub,
          patientId: patient.id,
          addressId: address.id,
          specialty: dto.specialty,
          offeredRate: dto.offeredRate,
          isUrgent: schedule.isUrgent,
          bookingType: schedule.bookingType,
          startDate: schedule.isUrgent ? null : schedule.startDate,
          endDate: schedule.isUrgent ? null : schedule.endDate,
          timeWindowStart: schedule.isUrgent ? null : schedule.timeWindowStart,
          timeWindowEnd: schedule.isUrgent ? null : schedule.timeWindowEnd,
          recurrenceDays: schedule.isUrgent ? [] : schedule.recurrenceDays,
          notes: dto.notes?.trim() || null,
          lat: address.latitude,
          lng: address.longitude,
          city: address.city,
          currentRadiusMeters: RADIUS_TIERS_METERS[0],
          maxRadiusMeters: RADIUS_TIERS_METERS[RADIUS_TIERS_METERS.length - 1],
          status: CareRequestStatus.OPEN,
          expiresAt,
        },
        include: {
          patient: { select: { id: true, name: true } },
          address: { select: { id: true, label: true, addressLine: true, city: true } },
          offers: {
            include: {
              caregiver: {
                include: { user: { select: { fullName: true, photoKey: true } } },
              },
            },
          },
        },
      });
    });

    await this.audit.log({
      actorId: user.sub,
      action: 'care_request.created',
      entityType: 'CareRequest',
      entityId: request.id,
      metadata: {
        specialty: request.specialty,
        offeredRate: request.offeredRate,
        city: request.city,
        isUrgent: schedule.isUrgent,
        bookingType: schedule.bookingType,
        visitCount: schedule.occurrences.length,
      },
    });

    const initialTargets = await this.findEligibleOnlineCaregivers({
      lat: Number(request.lat),
      lng: Number(request.lng),
      city: request.city,
      specialty: request.specialty,
      radiusMeters: request.currentRadiusMeters,
      offeredRate: request.offeredRate,
      isUrgent: schedule.isUrgent,
      occurrences: schedule.occurrences,
      timeWindowStart: schedule.timeWindowStart,
      timeWindowEnd: schedule.timeWindowEnd,
      now,
    });
    await this.notifyReachedCaregivers(request, initialTargets);

    return {
      ...(await this.formatCustomerRequest({
        ...request,
        isUrgent: schedule.isUrgent,
        bookingType: schedule.bookingType,
        startDate: schedule.startDate,
        endDate: schedule.endDate,
        timeWindowStart: schedule.timeWindowStart,
        timeWindowEnd: schedule.timeWindowEnd,
        recurrenceDays: schedule.recurrenceDays,
      })),
      onlineNotifiedCount: initialTargets.length,
    };
  }

  async getActiveCustomerRequest(user: AuthUser) {
    const req = await this.prisma.careRequest.findFirst({
      where: { customerId: user.sub, status: CareRequestStatus.OPEN },
      orderBy: { createdAt: 'desc' },
      include: {
        patient: { select: { id: true, name: true } },
        address: { select: { id: true, label: true, addressLine: true, city: true } },
        offers: {
          where: { status: CareOfferStatus.PENDING, expiresAt: { gt: new Date() } },
          orderBy: [{ offeredRate: 'asc' }, { etaMinutes: 'asc' }],
          include: { caregiver: { include: { user: { select: { fullName: true, photoKey: true } } } } },
        },
      },
    });
    if (!req) return null;
    const now = new Date();
    const updatedRadius = await this.syncOpenRequestState(req, now);
    if (req.expiresAt.getTime() <= now.getTime()) return null;
    return this.formatCustomerRequest({ ...req, currentRadiusMeters: updatedRadius });
  }

  async getCustomerRequest(user: AuthUser, id: string) {
    const req = await this.prisma.careRequest.findFirst({
      where: { id, customerId: user.sub },
      include: {
        patient: { select: { id: true, name: true } },
        address: { select: { id: true, label: true, addressLine: true, city: true } },
        offers: {
          where: { status: { in: [CareOfferStatus.PENDING, CareOfferStatus.ACCEPTED] } },
          orderBy: [{ offeredRate: 'asc' }, { etaMinutes: 'asc' }],
          include: { caregiver: { include: { user: { select: { fullName: true, photoKey: true } } } } },
        },
      },
    });
    if (!req) throw new NotFoundException('Care request not found');
    const updatedRadius = await this.syncOpenRequestState(req);
    const currentStatus =
      req.status === CareRequestStatus.OPEN && req.expiresAt.getTime() <= Date.now()
        ? CareRequestStatus.EXPIRED
        : req.status;
    return this.formatCustomerRequest({ ...req, status: currentStatus, currentRadiusMeters: updatedRadius });
  }

  async boostCustomerRate(user: AuthUser, id: string, dto: BoostCareRequestRateDto) {
    const existing = await this.prisma.careRequest.findFirst({ where: { id, customerId: user.sub } });
    if (!existing) throw new NotFoundException('Care request not found');
    if (existing.status !== CareRequestStatus.OPEN) {
      throw new BadRequestException('Only open care requests can update their offered fee');
    }
    const now = new Date();
    if (existing.expiresAt.getTime() <= now.getTime()) {
      throw new BadRequestException('This broadcast has expired');
    }
    const feeGuide = await this.getFeeGuide(existing.specialty, existing.city);
    if (dto.offeredRate < existing.offeredRate) {
      throw new BadRequestException('Updated fee cannot be lower than your current offered fee');
    }
    if (feeGuide.caregiverCount > 0 && dto.offeredRate < feeGuide.minRate) {
      throw new BadRequestException(
        `Offered fee cannot be less than the minimum caregiver fee (Rs ${Math.round(feeGuide.minRate / 100)})`,
      );
    }
    const extendedExpiry = new Date(Math.max(existing.expiresAt.getTime(), now.getTime() + 120_000));
    const updCount =
      (await this.prisma.careRequest.updateMany?.({
        where: { id, status: CareRequestStatus.OPEN, expiresAt: { gt: now } },
        data: { offeredRate: dto.offeredRate, expiresAt: extendedExpiry },
      })) ?? { count: 1 };
    if (updCount.count === 0) {
      throw new ConflictException('This care request is no longer open');
    }
    const updated = await this.prisma.careRequest.update({
      where: { id },
      data: { offeredRate: dto.offeredRate, expiresAt: extendedExpiry },
      include: {
        patient: { select: { id: true, name: true } },
        address: { select: { id: true, label: true, addressLine: true, city: true } },
        offers: {
          where: { status: CareOfferStatus.PENDING, expiresAt: { gt: now } },
          include: { caregiver: { include: { user: { select: { fullName: true, photoKey: true } } } } },
        },
      },
    });
    const schedule = updated.isUrgent === false ? this.occurrencesForRequest(updated, now) : null;
    const targets = await this.findEligibleOnlineCaregivers({
      lat: Number(updated.lat),
      lng: Number(updated.lng),
      city: updated.city,
      specialty: updated.specialty,
      radiusMeters: updated.currentRadiusMeters,
      offeredRate: updated.offeredRate,
      isUrgent: updated.isUrgent,
      occurrences: schedule?.occurrences,
      timeWindowStart: schedule?.timeWindowStart,
      timeWindowEnd: schedule?.timeWindowEnd,
      now,
    });
    if (targets.length > 0) {
      this.realtime?.emit(
        { users: targets.map((t) => t.userId) },
        RealtimeEvents.careRequestNew,
        {
          requestId: id,
          specialty: updated.specialty,
          offeredRate: updated.offeredRate,
          city: updated.city,
          currentRadiusMeters: updated.currentRadiusMeters,
          expiresAt: updated.expiresAt,
        },
      );
      this.realtime?.emit(
        { users: targets.map((t) => t.userId) },
        RealtimeEvents.careRequestUpdated,
        { requestId: id, offeredRate: updated.offeredRate, expiresAt: updated.expiresAt },
      );
    }
    return this.formatCustomerRequest(updated);
  }

  async cancelCustomerRequest(user: AuthUser, id: string) {
    const existing = await this.prisma.careRequest.findFirst({ where: { id, customerId: user.sub } });
    if (!existing) throw new NotFoundException('Care request not found');
    if (existing.status !== CareRequestStatus.OPEN) {
      throw new BadRequestException('Only open requests can be cancelled');
    }
    await this.prisma.$transaction([
      this.prisma.careRequest.updateMany({
        where: { id, status: CareRequestStatus.OPEN },
        data: { status: CareRequestStatus.CANCELLED },
      }),
      this.prisma.careOffer.updateMany({
        where: { requestId: id, status: CareOfferStatus.PENDING },
        data: { status: CareOfferStatus.EXPIRED },
      }),
    ]);
    await this.audit.log({
      actorId: user.sub,
      action: 'care_request.cancelled',
      entityType: 'CareRequest',
      entityId: id,
    });
    this.realtime?.emit({ roles: [UserRole.CAREGIVER] }, RealtimeEvents.careRequestClosed, {
      requestId: id,
      status: CareRequestStatus.CANCELLED,
    });
    return { ok: true as const };
  }

  /** Customer picks one winning caregiver offer -> atomically confirms Booking + Visit(s) and closes radar. */
  async acceptOffer(user: AuthUser, requestId: string, offerId: string) {
    const now = new Date();
    const lockMinutes = await this.config.getNumber('booking.immediateLockBeforeConfirmedMinutes').catch(() => 45);
    const imminentWhere = imminentConfirmedVisitWhere(now, lockMinutes);

    const req = await this.prisma.careRequest.findFirst({
      where: { id: requestId, customerId: user.sub },
    });
    if (!req) throw new NotFoundException('Care request not found');
    if (req.status !== CareRequestStatus.OPEN || req.expiresAt.getTime() <= now.getTime()) {
      throw new ConflictException('This care request is no longer open');
    }
    const initialOffer = await this.prisma.careOffer.findFirst({
      where: { id: offerId, requestId },
      include: { caregiver: { select: { id: true, userId: true, specialty: true } } },
    });
    if (!initialOffer) throw new NotFoundException('Offer not found');
    if (initialOffer.status !== CareOfferStatus.PENDING || initialOffer.expiresAt.getTime() <= now.getTime()) {
      throw new ConflictException('This offer has expired or is no longer available');
    }

    const cgId = initialOffer.caregiverId;
    const { booking, firstVisit, isUrgent, otherOfferUserIds } = await this.prisma.$transaction(async (tx) => {
      if (typeof (tx as { $executeRaw?: unknown }).$executeRaw === 'function') {
        await (tx as { $executeRaw: (q: TemplateStringsArray, ...v: unknown[]) => Promise<unknown> })
          .$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`cust:${user.sub}`})), pg_advisory_xact_lock(hashtext(${`cg:${cgId}`}))`;
      }
      const db = typeof (tx.visit as { findFirst?: unknown } | undefined)?.findFirst === 'function' ? tx : this.prisma;

      const freshReq = await tx.careRequest.findFirst({ where: { id: requestId, customerId: user.sub } });
      if (!freshReq || freshReq.status !== CareRequestStatus.OPEN || freshReq.expiresAt.getTime() <= now.getTime()) {
        throw new ConflictException('This care request is no longer open');
      }
      const freshOffer = await tx.careOffer.findFirst({ where: { id: offerId, requestId } });
      if (!freshOffer || freshOffer.status !== CareOfferStatus.PENDING || freshOffer.expiresAt.getTime() <= now.getTime()) {
        throw new ConflictException('This offer is no longer available');
      }

      const unpaidAccept =
        typeof (db as { payment?: { findFirst?: unknown } }).payment?.findFirst === 'function'
          ? await (db as PrismaService).payment.findFirst({
              where: {
                status: { in: ['PENDING', 'FAILED'] },
                visit: {
                  status: { in: [VisitStatus.CHECKED_OUT, VisitStatus.COMPLETED] },
                  booking: { customerId: user.sub },
                  payments: { none: { status: 'PAID' } },
                },
              },
              select: { visitId: true },
            })
          : null;
      const unpaidAcceptNoRow =
        !unpaidAccept && typeof (db.visit as { findMany?: unknown } | undefined)?.findMany === 'function'
          ? await Promise.resolve(
              db.visit.findMany({
                where: {
                  status: { in: [VisitStatus.CHECKED_OUT, VisitStatus.COMPLETED] },
                  booking: { customerId: user.sub },
                  payments: { none: { status: 'PAID' } },
                },
                take: 1,
                select: { id: true },
              }),
            )
              .then((rows) => rows?.[0])
              .catch(() => null)
          : null;
      if (unpaidAccept || unpaidAcceptNoRow) {
        throw new ConflictException({
          message: 'You have an unpaid visit balance. Complete payment before confirming another booking.',
          code: 'UNPAID_VISIT_PENDING',
          details: { visitId: unpaidAccept?.visitId ?? unpaidAcceptNoRow?.id },
        });
      }

      const schedule = this.occurrencesForRequest(freshReq, now);
      if (schedule.isUrgent) {
        const urgentWindowClash = await db.visit.findFirst({
          where: {
            booking: { caregiverId: cgId },
            OR: [
              { status: { in: ACTIVE_VISIT_STATUSES } },
              ...(imminentWhere ? [imminentWhere] : []),
              {
                status: { in: COMMITTED_VISIT_STATUSES },
                scheduledDate: schedule.startDate,
                timeWindowStart: { lt: schedule.timeWindowEnd },
                timeWindowEnd: { gt: schedule.timeWindowStart },
              },
            ],
          },
          select: { id: true },
        });
        if (urgentWindowClash) {
          throw new ConflictException('This caregiver just accepted or started another visit; please choose another offer');
        }

        const custLive = await db.visit.findFirst({
          where: { status: { in: ACTIVE_VISIT_STATUSES }, booking: { customerId: user.sub } },
          select: { id: true },
        });
        if (custLive) {
          throw new ConflictException('Complete your live visit before confirming another booking');
        }
      } else {
        const dateFilter =
          schedule.occurrences.length > 1 ? { in: schedule.occurrences } : schedule.occurrences[0]!;
        const cgConflict = await db.visit.findFirst({
          where: {
            status: { in: COMMITTED_VISIT_STATUSES },
            booking: { caregiverId: cgId },
            scheduledDate: dateFilter,
            timeWindowStart: { lt: schedule.timeWindowEnd },
            timeWindowEnd: { gt: schedule.timeWindowStart },
          },
          select: { id: true },
        });
        if (cgConflict) {
          throw new ConflictException('This caregiver already accepted another booking for that schedule');
        }

        const custConflict = await db.visit.findFirst({
          where: {
            status: { in: [VisitStatus.REQUESTED, ...COMMITTED_VISIT_STATUSES] },
            booking: { customerId: user.sub, status: { in: [BookingStatus.REQUESTED, BookingStatus.CONFIRMED] } },
            scheduledDate: dateFilter,
            timeWindowStart: { lt: schedule.timeWindowEnd },
            timeWindowEnd: { gt: schedule.timeWindowStart },
          },
          select: { id: true },
        });
        if (custConflict) {
          throw new ConflictException('You already have a visit scheduled during that date and time window');
        }
      }

      const createdBooking = await tx.booking.create({
        data: {
          customerId: user.sub,
          patientId: freshReq.patientId,
          caregiverId: cgId,
          addressId: freshReq.addressId,
          type: schedule.bookingType,
          recurrenceRule:
            schedule.bookingType === BookingType.RECURRING
              ? {
                  weekdays: schedule.recurrenceDays,
                  startDate: schedule.startDate.toISOString().slice(0, 10),
                  endDate: schedule.endDate.toISOString().slice(0, 10),
                }
              : undefined,
          startDate: schedule.startDate,
          endDate: schedule.endDate,
          timeWindowStart: schedule.timeWindowStart,
          timeWindowEnd: schedule.timeWindowEnd,
          serviceType: initialOffer.caregiver.specialty,
          rateSnapshot: freshOffer.offeredRate,
          discountAmount: 0,
          isImmediate: schedule.isUrgent,
          respondBy: now,
          status: BookingStatus.CONFIRMED,
        },
      });
      const firstCreatedVisit = await tx.visit.create({
        data: {
          bookingId: createdBooking.id,
          scheduledDate: schedule.occurrences[0]!,
          timeWindowStart: schedule.timeWindowStart,
          timeWindowEnd: schedule.timeWindowEnd,
          status: VisitStatus.CONFIRMED,
        },
      });
      if (schedule.occurrences.length > 1) {
        await tx.visit.createMany({
          data: schedule.occurrences.slice(1).map((scheduledDate) => ({
            bookingId: createdBooking.id,
            scheduledDate,
            timeWindowStart: schedule.timeWindowStart,
            timeWindowEnd: schedule.timeWindowEnd,
            status: VisitStatus.CONFIRMED,
          })),
        });
      }

      const compOffers = await tx.careOffer.findMany({
        where: { requestId, id: { not: offerId } },
        select: { caregiver: { select: { userId: true } } },
      });

      await tx.careOffer.update({
        where: { id: offerId },
        data: { status: CareOfferStatus.ACCEPTED },
      });
      await tx.careOffer.updateMany({
        where: { requestId, id: { not: offerId }, status: CareOfferStatus.PENDING },
        data: { status: CareOfferStatus.REJECTED },
      });
      await tx.careRequest.update({
        where: { id: requestId },
        data: {
          status: CareRequestStatus.ACCEPTED,
          acceptedOfferId: offerId,
          bookingId: createdBooking.id,
        },
      });

      return {
        booking: createdBooking,
        firstVisit: firstCreatedVisit,
        isUrgent: schedule.isUrgent,
        otherOfferUserIds: compOffers.map((o) => o.caregiver.userId),
      };
    });

    await this.audit.log({
      actorId: user.sub,
      action: 'care_request.accepted',
      entityType: 'CareRequest',
      entityId: requestId,
      metadata: { offerId, bookingId: booking.id, caregiverId: cgId, agreedRate: booking.rateSnapshot },
    });

    const winnerUserId = initialOffer.caregiver.userId;
    await this.notifications.notify({
      userId: winnerUserId,
      event: 'care_request.won',
      payload: {
        bookingId: booking.id,
        visitId: firstVisit.id,
        careRequestId: requestId,
        agreedRate: booking.rateSnapshot,
        isUrgent,
      },
      message: isUrgent
        ? `Your offer of Rs ${Math.round(booking.rateSnapshot / 100)} was accepted! Head to the visit screen to start travel.`
        : `Your offer of Rs ${Math.round(booking.rateSnapshot / 100)}/visit was accepted! Check your confirmed visits.`,
    });

    // Tell the winning caregiver + close the radar card for everyone else immediately.
    this.realtime?.emit({ users: [winnerUserId] }, RealtimeEvents.careRequestClosed, {
      requestId,
      status: CareRequestStatus.ACCEPTED,
      acceptedByMe: true,
      bookingId: booking.id,
      visitId: firstVisit.id,
    });
    const otherUsers = otherOfferUserIds.filter((uid) => uid !== winnerUserId);
    if (otherUsers.length > 0) {
      this.realtime?.emit({ users: otherUsers }, RealtimeEvents.careRequestClosed, {
        requestId,
        status: CareRequestStatus.ACCEPTED,
        acceptedByMe: false,
      });
    }
    this.realtime?.emit({ roles: [UserRole.CAREGIVER] }, RealtimeEvents.careRequestClosed, {
      requestId,
      status: CareRequestStatus.ACCEPTED,
      acceptedCaregiverId: cgId,
    });
    this.realtime?.entityUpdated(
      { users: [user.sub, winnerUserId] },
      { type: 'booking', id: booking.id, action: 'created', status: BookingStatus.CONFIRMED },
    );

    return {
      requestId,
      offerId,
      bookingId: booking.id,
      visitId: firstVisit.id,
      agreedRate: booking.rateSnapshot,
    };
  }

  /** Customer declines a single pending caregiver offer without cancelling the whole broadcast. */
  async declineOffer(user: AuthUser, requestId: string, offerId: string) {
    const req = await this.prisma.careRequest.findFirst({
      where: { id: requestId, customerId: user.sub },
      select: { id: true, status: true },
    });
    if (!req) throw new NotFoundException('Care request not found');
    if (req.status !== CareRequestStatus.OPEN) {
      throw new BadRequestException('This broadcast is no longer open');
    }

    const offer = await this.prisma.careOffer.findFirst({
      where: { id: offerId, requestId },
      include: { caregiver: { select: { userId: true } } },
    });
    if (!offer || offer.status !== CareOfferStatus.PENDING) {
      throw new NotFoundException('Offer is no longer available');
    }

    await this.prisma.careOffer.updateMany({
      where: { id: offerId, requestId, status: CareOfferStatus.PENDING },
      data: { status: CareOfferStatus.REJECTED },
    });

    await this.audit.log({
      actorId: user.sub,
      action: 'care_offer.declined',
      entityType: 'CareOffer',
      entityId: offerId,
      metadata: { requestId, caregiverId: offer.caregiverId },
    });

    this.realtime?.emit({ users: [user.sub, offer.caregiver.userId] }, RealtimeEvents.careOfferUpsert, {
      requestId,
      offerId,
      caregiverId: offer.caregiverId,
      rejected: true,
    });

    return { ok: true as const };
  }

  /** Caregiver live radar: OPEN requests (urgent, scheduled, and regular) inside expanding radius. */
  async getCaregiverRadar(user: AuthUser) {
    const profile = await this.caregiverProfileForUser(user.sub);
    const now = new Date();
    const [maxAgeMinutes, speedKmh, lockMinutes] = await Promise.all([
      this.config.getNumber('caregiver.availableNowMaxFixAgeMinutes').catch(() => 10),
      this.config.getNumber('booking.immediateAvgSpeedKmh').catch(() => 30),
      this.config.getNumber('booking.immediateLockBeforeConfirmedMinutes').catch(() => 45),
    ]);

    const freshFix = Boolean(
      profile.locationUpdatedAt && now.getTime() - profile.locationUpdatedAt.getTime() <= maxAgeMinutes * 60_000,
    );
    if (
      profile.verificationStatus !== VerificationStatus.APPROVED ||
      !freshFix ||
      profile.currentLat === null ||
      profile.currentLng === null
    ) {
      return {
        availableNow: false,
        online: false,
        acceptingImmediate: profile.acceptingImmediate,
        busyUrgent: false,
        caregiverLat: null,
        caregiverLng: null,
        items: [],
      };
    }

    const imminentWhere = imminentConfirmedVisitWhere(now, lockMinutes);
    const busyCount = await this.prisma.visit.count({
      where: {
        booking: { caregiverId: profile.id },
        ...(imminentWhere
          ? { OR: [{ status: { in: ACTIVE_VISIT_STATUSES } }, imminentWhere] }
          : { status: { in: ACTIVE_VISIT_STATUSES } }),
      },
    });
    const busyUrgent = busyCount > 0;

    const openRequests = await this.prisma.careRequest.findMany({
      where: {
        status: CareRequestStatus.OPEN,
        specialty: profile.specialty,
      },
      orderBy: { createdAt: 'desc' },
      include: {
        patient: { select: { name: true, gender: true } },
        address: { select: { city: true, addressLine: true } },
        offers: {
          where: { caregiverId: profile.id },
          take: 1,
        },
      },
    });

    const cgLat = Number(profile.currentLat);
    const cgLng = Number(profile.currentLng);
    const cgCities = (profile.serviceArea as { cities?: string[] } | null)?.cities ?? [];

    const metersPerMinute = (Math.max(speedKmh, 1) * 1000) / 60;
    const isGlobalTier = (radius: number) => radius >= RADIUS_TIERS_METERS[RADIUS_TIERS_METERS.length - 1]!;

    const cgCommittedVisits =
      typeof (this.prisma.visit as { findMany?: unknown } | undefined)?.findMany === 'function'
        ? await this.prisma.visit.findMany({
            where: { status: { in: COMMITTED_VISIT_STATUSES }, booking: { caregiverId: profile.id } },
            select: { scheduledDate: true, timeWindowStart: true, timeWindowEnd: true },
          })
        : [];

    const visible: Array<Record<string, unknown>> = [];
    for (const r of openRequests) {
      const reqIsUrgent = r.isUrgent !== false;
      if (reqIsUrgent && (!profile.acceptingImmediate || busyUrgent)) continue;

      const activeRadius = await this.syncOpenRequestState(r, now);
      if (r.expiresAt.getTime() <= now.getTime()) continue;
      const dist = Math.round(distanceMeters(cgLat, cgLng, Number(r.lat), Number(r.lng)));
      const coversCity = cgCities.length === 0 || cgCities.includes(r.city);
      const inRange = isGlobalTier(activeRadius)
        ? dist <= activeRadius || coversCity
        : dist <= activeRadius;
      if (!inRange) continue;
      if (!isRateWithinCounterWindow(r.offeredRate, effectiveCaregiverMin(profile))) continue;

      let schedule: ResolvedCareSchedule | null = null;
      if (!reqIsUrgent && r.startDate && r.timeWindowStart && r.timeWindowEnd) {
        schedule = this.occurrencesForRequest(r, now);
        const occDays = new Set(schedule.occurrences.map((d) => d.toISOString().slice(0, 10)));
        const hasClashInPrefetched = (cgCommittedVisits ?? []).some(
          (v) =>
            occDays.has(new Date(v.scheduledDate).toISOString().slice(0, 10)) &&
            v.timeWindowStart < schedule!.timeWindowEnd &&
            v.timeWindowEnd > schedule!.timeWindowStart,
        );
        if (hasClashInPrefetched) continue;
      }

      const myOffer = r.offers[0];
      visible.push({
        id: r.id,
        specialty: r.specialty,
        offeredRate: r.offeredRate,
        isUrgent: reqIsUrgent,
        bookingType: r.bookingType ?? BookingType.SINGLE,
        startDate: schedule ? schedule.startDate.toISOString().slice(0, 10) : null,
        endDate: schedule ? schedule.endDate.toISOString().slice(0, 10) : null,
        timeWindowStart: schedule ? schedule.timeWindowStart : null,
        timeWindowEnd: schedule ? schedule.timeWindowEnd : null,
        recurrenceDays: schedule ? schedule.recurrenceDays : [],
        visitCount: schedule ? schedule.occurrences.length : 1,
        notes: r.notes,
        // Zone-level coordinates (~110m precision) and city/neighborhood preview before acceptance (privacy).
        lat: Math.round(Number(r.lat) * 1000) / 1000,
        lng: Math.round(Number(r.lng) * 1000) / 1000,
        city: r.city,
        addressPreview: r.address.city,
        patientFirstName: r.patient.name.split(' ')[0] ?? r.patient.name,
        distanceMeters: dist,
        etaMinutes: Math.max(1, Math.ceil(dist / metersPerMinute)),
        currentRadiusMeters: activeRadius,
        expiresAt: r.expiresAt,
        createdAt: r.createdAt,
        minRatePerVisit: profile.minRatePerVisit,
        maxRatePerVisit: profile.maxRatePerVisit,
        myOffer: myOffer
          ? {
              id: myOffer.id,
              offeredRate: myOffer.offeredRate,
              note: myOffer.note,
              status: myOffer.status,
              expiresAt: myOffer.expiresAt,
            }
          : null,
      });
    }

    visible.sort((a, b) => Number(a['distanceMeters']) - Number(b['distanceMeters']));
    return {
      availableNow: Boolean(profile.acceptingImmediate) && !busyUrgent,
      online: true,
      acceptingImmediate: profile.acceptingImmediate,
      busyUrgent,
      caregiverLat: cgLat,
      caregiverLng: cgLng,
      items: visible,
    };
  }

  /** Caregiver accepts customer's price or sends a counter-offer on an OPEN request. */
  async submitOffer(user: AuthUser, requestId: string, dto: SubmitCareOfferDto) {
    const profile = await this.caregiverProfileForUser(user.sub);
    const now = new Date();
    const [maxAgeMinutes, speedKmh, lockMinutes] = await Promise.all([
      this.config.getNumber('caregiver.availableNowMaxFixAgeMinutes').catch(() => 10),
      this.config.getNumber('booking.immediateAvgSpeedKmh').catch(() => 30),
      this.config.getNumber('booking.immediateLockBeforeConfirmedMinutes').catch(() => 45),
    ]);

    if (profile.verificationStatus !== VerificationStatus.APPROVED) {
      throw new BadRequestException('Only verified caregivers can submit offers');
    }
    const freshFix = Boolean(
      profile.locationUpdatedAt && now.getTime() - profile.locationUpdatedAt.getTime() <= maxAgeMinutes * 60_000,
    );
    if (!freshFix || profile.currentLat === null || profile.currentLng === null) {
      throw new BadRequestException('Go online with a live location before sending an offer');
    }

    const req = await this.prisma.careRequest.findUnique({ where: { id: requestId } });
    if (!req) throw new NotFoundException('Care request not found');
    const schedule = this.occurrencesForRequest(req, now);

    if (schedule.isUrgent) {
      if (!profile.acceptingImmediate) {
        throw new BadRequestException('Turn on urgent visits before sending an offer on urgent requests');
      }
      const imminentWhere = imminentConfirmedVisitWhere(now, lockMinutes);
      const busyCount = await this.prisma.visit.count({
        where: {
          booking: { caregiverId: profile.id },
          ...(imminentWhere
            ? { OR: [{ status: { in: ACTIVE_VISIT_STATUSES } }, imminentWhere] }
            : { status: { in: ACTIVE_VISIT_STATUSES } }),
        },
      });
      if (busyCount > 0) {
        throw new BadRequestException(
          'You have an active visit, pending checkout, or upcoming confirmed visit starting soon',
        );
      }
    } else {
      const dateFilter =
        schedule.occurrences.length > 1 ? { in: schedule.occurrences } : schedule.occurrences[0]!;
      const clash = await this.prisma.visit.findFirst({
        where: {
          status: { in: COMMITTED_VISIT_STATUSES },
          booking: { caregiverId: profile.id },
          scheduledDate: dateFilter,
          timeWindowStart: { lt: schedule.timeWindowEnd },
          timeWindowEnd: { gt: schedule.timeWindowStart },
        },
        select: { id: true },
      });
      if (clash) {
        throw new BadRequestException('This request conflicts with one of your confirmed visits');
      }
    }
    const activeRadius = await this.syncOpenRequestState(req, now);
    if (req.status !== CareRequestStatus.OPEN || req.expiresAt.getTime() <= now.getTime()) {
      throw new ConflictException('This request is no longer open');
    }
    if (req.specialty !== profile.specialty) {
      throw new BadRequestException('This request is for a different clinical specialty');
    }

    const dist = Math.round(distanceMeters(Number(profile.currentLat), Number(profile.currentLng), Number(req.lat), Number(req.lng)));
    const cgCities = (profile.serviceArea as { cities?: string[] } | null)?.cities ?? [];
    const isGlobalTier = activeRadius >= RADIUS_TIERS_METERS[RADIUS_TIERS_METERS.length - 1]!;
    const coversCity = cgCities.length === 0 || cgCities.includes(req.city);
    if (!(isGlobalTier ? dist <= activeRadius || coversCity : dist <= activeRadius)) {
      throw new BadRequestException('You are outside the current broadcast radius for this request');
    }

    const finalRate = dto.offeredRate ?? req.offeredRate;
    const cgMinRate = profile.minRatePerVisit ?? profile.ratePerVisit;
    if (cgMinRate !== null && cgMinRate !== undefined && finalRate < cgMinRate) {
      throw new BadRequestException(
        `Offered rate cannot be lower than your minimum rate (Rs ${Math.round(cgMinRate / 100)})`,
      );
    }
    if (profile.maxRatePerVisit !== null && profile.maxRatePerVisit !== undefined && finalRate > profile.maxRatePerVisit) {
      throw new BadRequestException(
        `Offered rate cannot exceed your maximum rate (Rs ${Math.round(profile.maxRatePerVisit / 100)})`,
      );
    }

    const existingOffer =
      typeof this.prisma.careOffer.findUnique === 'function'
        ? await this.prisma.careOffer.findUnique({
            where: { requestId_caregiverId: { requestId, caregiverId: profile.id } },
          })
        : null;
    if (
      existingOffer &&
      existingOffer.status === CareOfferStatus.PENDING &&
      existingOffer.expiresAt.getTime() > now.getTime()
    ) {
      throw new ConflictException(
        'You already have a pending offer on this request. Withdraw it first to send a new offer.',
      );
    }
    if (
      existingOffer &&
      existingOffer.updatedAt instanceof Date &&
      now.getTime() - existingOffer.updatedAt.getTime() < 10_000
    ) {
      throw new BadRequestException('Please wait a few seconds before sending another offer.');
    }

    const metersPerMinute = (Math.max(speedKmh, 1) * 1000) / 60;
    const etaMinutes = Math.max(1, Math.ceil(dist / metersPerMinute));
    const offerExpiresAt = new Date(Math.min(req.expiresAt.getTime(), now.getTime() + OFFER_TTL_MS));

    const offer = await this.prisma.$transaction(async (tx) => {
      if (typeof (tx as { $executeRaw?: unknown }).$executeRaw === 'function') {
        await (tx as { $executeRaw: (q: TemplateStringsArray, ...v: unknown[]) => Promise<unknown> })
          .$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`carereq:${requestId}`}))`;
      }
      if (typeof (tx.careRequest as { findUnique?: unknown } | undefined)?.findUnique === 'function') {
        const freshReq = await tx.careRequest.findUnique({ where: { id: requestId }, select: { status: true, expiresAt: true } });
        if (freshReq && (freshReq.status !== CareRequestStatus.OPEN || freshReq.expiresAt.getTime() <= now.getTime())) {
          throw new ConflictException('This request is no longer open');
        }
      }
      return tx.careOffer.upsert({
        where: { requestId_caregiverId: { requestId, caregiverId: profile.id } },
        create: {
          requestId,
          caregiverId: profile.id,
          offeredRate: finalRate,
          etaMinutes,
          distanceMeters: dist,
          note: dto.note?.trim() || null,
          status: CareOfferStatus.PENDING,
          expiresAt: offerExpiresAt,
        },
        update: {
          offeredRate: finalRate,
          etaMinutes,
          distanceMeters: dist,
          note: dto.note?.trim() || null,
          status: CareOfferStatus.PENDING,
          expiresAt: offerExpiresAt,
        },
      });
    });

    await this.notifications.notify({
      userId: req.customerId,
      event: 'care_offer.received',
      payload: {
        careRequestId: requestId,
        offerId: offer.id,
        caregiverName: profile.user.fullName || 'Caregiver',
        offeredRate: finalRate,
        etaMinutes,
        distanceMeters: dist,
      },
      message: `${profile.user.fullName || 'A caregiver'} (${(dist / 1000).toFixed(1)} km, ~${etaMinutes} min) offered Rs ${Math.round(finalRate / 100)}.`,
    });
    this.realtime?.emit({ users: [req.customerId] }, RealtimeEvents.careOfferUpsert, {
      requestId,
      offerId: offer.id,
      caregiverId: profile.id,
      offeredRate: finalRate,
      etaMinutes,
      distanceMeters: dist,
    });

    return offer;
  }

  async withdrawOffer(user: AuthUser, requestId: string) {
    const profile = await this.caregiverProfileForUser(user.sub);
    const updated = await this.prisma.careOffer.updateMany({
      where: { requestId, caregiverId: profile.id, status: CareOfferStatus.PENDING },
      data: { status: CareOfferStatus.WITHDRAWN },
    });
    if (updated.count > 0) {
      const req = await this.prisma.careRequest.findUnique({ where: { id: requestId }, select: { customerId: true } });
      if (req) {
        this.realtime?.emit({ users: [req.customerId] }, RealtimeEvents.careOfferUpsert, {
          requestId,
          caregiverId: profile.id,
          withdrawn: true,
        });
      }
    }
    return { ok: true as const };
  }
}

@ApiTags('Customer Care Requests (Live Radar)')
@ApiBearerAuth()
@Roles(UserRole.CUSTOMER)
@Controller('customer/care-requests')
export class CustomerCareRequestsController {
  constructor(private readonly service: CareRequestsService) {}

  @Get('fee-guide')
  @ApiOperation({ summary: 'Compute dynamic min/max/suggested rates and preset chips from registered caregivers.' })
  feeGuide(@Query('specialty') specialty?: Specialty, @Query('city') city?: string) {
    return this.service.getFeeGuide(specialty ?? Specialty.DOCTOR, city);
  }

  @Post()
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  @ApiOperation({ summary: 'Broadcast a live care request to online nearby caregivers (expanding radius).' })
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateCareRequestDto) {
    return this.service.createCustomerRequest(user, dto);
  }

  @Get('active')
  @ApiOperation({ summary: 'Get the customer open care broadcast with live caregiver offers (if any).' })
  getActive(@CurrentUser() user: AuthUser) {
    return this.service.getActiveCustomerRequest(user);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get a single customer care broadcast and its offers.' })
  getOne(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.getCustomerRequest(user, id);
  }

  @Patch(':id/rate')
  @ApiOperation({ summary: 'Boost or adjust the customer offered fee on an open broadcast.' })
  boostRate(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: BoostCareRequestRateDto,
  ) {
    return this.service.boostCustomerRate(user, id, dto);
  }

  @Post(':id/cancel')
  @ApiOperation({ summary: 'Cancel an open care broadcast before choosing a caregiver.' })
  cancel(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.cancelCustomerRequest(user, id);
  }

  @Post(':id/offers/:offerId/accept')
  @ApiOperation({ summary: 'Accept one caregiver offer and atomically confirm the Booking + Visit.' })
  acceptOffer(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('offerId', ParseUUIDPipe) offerId: string,
  ) {
    return this.service.acceptOffer(user, id, offerId);
  }

  @Post(':id/offers/:offerId/decline')
  @ApiOperation({ summary: 'Decline one caregiver offer without cancelling the broadcast.' })
  declineOffer(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('offerId', ParseUUIDPipe) offerId: string,
  ) {
    return this.service.declineOffer(user, id, offerId);
  }
}

@ApiTags('Caregiver Care Requests Radar')
@ApiBearerAuth()
@Roles(UserRole.CAREGIVER)
@Controller('caregiver/care-requests')
export class CaregiverCareRequestsController {
  constructor(private readonly service: CareRequestsService) {}

  @Get('radar')
  @ApiOperation({ summary: 'Fetch open live broadcasts currently in range for the online caregiver.' })
  radar(@CurrentUser() user: AuthUser) {
    return this.service.getCaregiverRadar(user);
  }

  @Post(':id/offers')
  @Throttle({ default: { limit: 6, ttl: 60_000 } })
  @ApiOperation({ summary: 'Accept the customer fee or send a counter-offer on an open care request.' })
  submitOffer(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SubmitCareOfferDto,
  ) {
    return this.service.submitOffer(user, id, dto);
  }

  @Delete(':id/offers/mine')
  @ApiOperation({ summary: 'Withdraw a previously submitted pending offer.' })
  withdraw(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.withdrawOffer(user, id);
  }
}

@Module({
  imports: [PlatformConfigModule, NotificationsModule],
  controllers: [CustomerCareRequestsController, CaregiverCareRequestsController],
  providers: [CareRequestsService],
  exports: [CareRequestsService],
})
export class CareRequestsModule {}
