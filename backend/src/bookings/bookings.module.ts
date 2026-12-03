import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Injectable,
  Module,
  NotFoundException,
  Optional,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiProperty,
  ApiPropertyOptional,
  ApiTags,
} from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsIn,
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
  PaymentStatus,
  Prisma,
  UserRole,
  VisitStatus,
} from '../generated/prisma/client.js';
import { AuditService } from '../common/audit/audit.module.js';
import type { AuthUser } from '../common/decorators/current-user.decorator.js';
import { CurrentUser } from '../common/decorators/current-user.decorator.js';
import { Roles } from '../common/decorators/roles.decorator.js';
import { Paginated, paginate } from '../common/dto/pagination.js';
import { PrismaService } from '../common/prisma/prisma.service.js';
import { StorageService, withFileUrl } from '../common/storage/storage.module.js';
import { RealtimeService } from '../realtime/realtime.service.js';
import { NotificationsModule, NotificationsService } from '../notifications/notifications.module.js';
import { PromosModule, PromosService } from '../promos/promos.module.js';
import { PlatformConfigModule, ConfigService } from '../config/platform-config.module.js';
import { distanceMeters } from '../visits/visits.module.js';
import {
  expandScheduleOccurrences,
  imminentConfirmedVisitWhere,
  scheduledVisitInstant,
  toDateOnlyUtc,
} from '../common/pakistan-time.js';
import { CaregiversModule, CaregiversService } from '../caregivers/caregivers.module.js';

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** A caregiver actively engaged with a patient or finishing checkout (note/payment pending). */
const ACTIVE_VISIT_STATUSES: VisitStatus[] = [
  VisitStatus.EN_ROUTE,
  VisitStatus.CHECKED_IN,
  VisitStatus.IN_PROGRESS,
  VisitStatus.CHECKED_OUT,
];

/** A visit the caregiver has already committed to; a new overlapping slot must not be accepted. */
const COMMITTED_VISIT_STATUSES: VisitStatus[] = [
  VisitStatus.CONFIRMED,
  VisitStatus.EN_ROUTE,
  VisitStatus.CHECKED_IN,
  VisitStatus.IN_PROGRESS,
  VisitStatus.CHECKED_OUT,
];

/** Anti-abuse limit on customer-initiated cancellations in a rolling 24h window. */
const MAX_CUSTOMER_CANCELS_PER_24H = 3;

/** Anti-spam limit on rescheduling visits under a single booking. */
const MAX_RESCHEDULES_PER_BOOKING = 3;

/** Cooldown (minutes) before a customer can re-book the exact same caregiver after cancelling them. */
const SAME_CAREGIVER_CANCEL_COOLDOWN_MINUTES = 30;

function toDateOnly(value: string): Date {
  return toDateOnlyUtc(value);
}

export class CreateBookingDto {
  @ApiProperty({
    format: 'uuid',
    example: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
    description: 'Patient profile UUID (registered under customer)',
  })
  @IsUUID()
  patientId!: string;

  @ApiProperty({
    format: 'uuid',
    example: 'c1b2c3d4-e5f6-7890-abcd-ef1234567890',
    description: 'Caregiver profile UUID (must be an APPROVED caregiver)',
  })
  @IsUUID()
  caregiverId!: string;

  @ApiProperty({
    format: 'uuid',
    example: 'd1b2c3d4-e5f6-7890-abcd-ef1234567890',
    description: 'Saved address UUID for the home visit location',
  })
  @IsUUID()
  addressId!: string;

  @ApiPropertyOptional({
    enum: BookingType,
    example: BookingType.SINGLE,
    description: 'Booking schedule type: SINGLE (default) or RECURRING',
  })
  @IsOptional()
  @IsEnum(BookingType)
  type?: BookingType;

  @ApiProperty({
    example: '2026-10-25',
    description: 'Start date of the booking (YYYY-MM-DD)',
  })
  @IsDateString()
  startDate!: string;

  @ApiProperty({
    example: '2026-10-25',
    description: 'End date of the booking (YYYY-MM-DD). Same as startDate for SINGLE.',
  })
  @IsDateString()
  endDate!: string;

  @ApiProperty({ example: '09:00', description: 'Daily arrival time window start (HH:mm)' })
  @IsString()
  @Matches(TIME_RE)
  timeWindowStart!: string;

  @ApiProperty({ example: '11:00', description: 'Daily arrival time window end (HH:mm)' })
  @IsString()
  @Matches(TIME_RE)
  timeWindowEnd!: string;

  @ApiPropertyOptional({
    description: 'Recurring days-of-week as integers (1=Mon..7=Sun). Required for RECURRING bookings.',
    example: [1, 3, 5],
    type: [Number],
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(7)
  @IsInt({ each: true })
  @Min(1, { each: true })
  @Max(7, { each: true })
  weekdays?: number[];

  @ApiPropertyOptional({
    description: 'Optional discount promo code (e.g. WELCOME10)',
    example: 'WELCOME10',
  })
  @IsOptional()
  @IsString()
  @MaxLength(24)
  promoCode?: string;

  @ApiPropertyOptional({
    example: false,
    description:
      'ASAP request: shorter response window (booking.immediateRespondWindowMinutes) and the ' +
      "caregiver's last known location must be within booking.immediateMaxDistanceMeters of the visit address.",
  })
  @IsOptional()
  @IsBoolean()
  isImmediate?: boolean;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'Optional existing open booking UUID to atomically cancel and replace when the customer confirms overriding their pending/scheduled booking.',
  })
  @IsOptional()
  @IsUUID()
  replaceExistingBookingId?: string;

  @ApiPropertyOptional({
    example: 300000,
    description:
      'Optional customer-offered rate per visit (paisa). Must satisfy the caregiver pricing bracket and never go below minRatePerVisit.',
  })
  @IsOptional()
  @IsInt()
  @Min(1000)
  @Max(50_000_000)
  @Type(() => Number)
  offeredRate?: number;
}

export class CancelBookingDto {
  @ApiPropertyOptional({
    example: 'Travel plans changed; will rebook next week.',
    description: 'Customer cancellation reason',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class RescheduleVisitDto {
  @ApiProperty({
    format: 'uuid',
    example: 'v1b2c3d4-e5f6-7890-abcd-ef1234567890',
    description: 'Visit UUID to reschedule',
  })
  @IsUUID()
  visitId!: string;

  @ApiProperty({
    example: '2026-10-28',
    description: 'New date for the visit (YYYY-MM-DD)',
  })
  @IsDateString()
  newDate!: string;

  @ApiProperty({ example: '10:00', description: 'New time window start (HH:mm)' })
  @IsString()
  @Matches(TIME_RE)
  timeWindowStart!: string;

  @ApiProperty({ example: '12:00', description: 'New time window end (HH:mm)' })
  @IsString()
  @Matches(TIME_RE)
  timeWindowEnd!: string;
}

export class RejectBookingDto extends CancelBookingDto {}

/** The customer UI's tabs: waiting = REQUESTED; active = CONFIRMED with a visit still open; past = everything else. */
export const BOOKING_GROUPS = ['active', 'waiting', 'past', 'all'] as const;
export type BookingGroup = (typeof BOOKING_GROUPS)[number];

/** Visit outcomes that close a visit for good; a booking whose every visit is in one of these is finished. */
const FINISHED_VISIT_STATUSES: VisitStatus[] = [VisitStatus.COMPLETED, VisitStatus.CANCELLED, VisitStatus.DECLINED];

/** A CONFIRMED booking that still has a visit to do (no visits yet counts as not finished). */
const ACTIVE_BOOKING_WHERE: Prisma.BookingWhereInput = {
  status: BookingStatus.CONFIRMED,
  OR: [{ visits: { none: {} } }, { visits: { some: { status: { notIn: FINISHED_VISIT_STATUSES } } } }],
};

export function bookingGroupWhere(group: BookingGroup | undefined): Prisma.BookingWhereInput {
  switch (group) {
    case 'waiting':
      return { status: BookingStatus.REQUESTED };
    case 'active':
      return ACTIVE_BOOKING_WHERE;
    case 'past':
      return { NOT: [{ status: BookingStatus.REQUESTED }, ACTIVE_BOOKING_WHERE] };
    default:
      return {};
  }
}

/** Same rule as bookingGroupWhere, for one loaded booking (exposed as `derivedStatus`). */
export function derivedBookingGroup(booking: {
  status: BookingStatus;
  visits: Array<{ status: VisitStatus }>;
}): Exclude<BookingGroup, 'all'> {
  if (booking.status === BookingStatus.REQUESTED) return 'waiting';
  const finished =
    booking.visits.length > 0 && booking.visits.every((v) => FINISHED_VISIT_STATUSES.includes(v.status));
  return booking.status === BookingStatus.CONFIRMED && !finished ? 'active' : 'past';
}

/** Free-text search across patient / the other party's name / the rate (PKR or paisa). */
function bookingSearchWhere(q: string | undefined, side: 'customer' | 'caregiver'): Prisma.BookingWhereInput {
  const term = q?.trim();
  if (!term) return {};
  const contains = { contains: term, mode: 'insensitive' as const };
  const amount = /^\d+(\.\d+)?$/.test(term) ? Number(term) : null;
  return {
    OR: [
      { patient: { name: contains } },
      side === 'customer'
        ? { caregiver: { user: { fullName: contains } } }
        : { customer: { fullName: contains } },
      ...(amount !== null
        ? [{ rateSnapshot: { in: [Math.round(amount), Math.round(amount * 100)] } }]
        : []),
    ],
  };
}

export class ListBookingsQueryDto {
  @ApiPropertyOptional({ enum: BookingStatus, description: 'Filter by booking status' })
  @IsOptional()
  @IsEnum(BookingStatus)
  status?: BookingStatus;

  @ApiPropertyOptional({
    enum: BOOKING_GROUPS,
    description: 'UI tab: waiting (REQUESTED), active (CONFIRMED with a visit still open), past (everything else), all. Each item also carries derivedStatus.',
  })
  @IsOptional()
  @IsIn(BOOKING_GROUPS)
  group?: BookingGroup;

  @ApiPropertyOptional({ example: 'Ayesha', description: 'Free-text search: patient name, the other party\'s name, or the rate (PKR or paisa)' })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  q?: string;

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

export function expandOccurrences(
  startDate: Date,
  endDate: Date,
  type: BookingType,
  weekdays: number[],
): Date[] {
  return expandScheduleOccurrences(startDate, endDate, type, weekdays);
}

@Injectable()
export class BookingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly promos: PromosService,
    private readonly storage: StorageService,
    private readonly config: ConfigService,
    private readonly caregivers: CaregiversService,
    @Optional() private readonly realtime?: RealtimeService,
  ) {}

  /** Tell both parties' open screens a booking changed, so no reload is needed. */
  private bookingChanged(
    id: string,
    action: string,
    status: string,
    customerId: string,
    caregiverUserId: string | null | undefined,
  ) {
    this.realtime?.entityUpdated(
      { users: [customerId, caregiverUserId] },
      { type: 'booking', id, action, status },
    );
  }

  /**
   * Hold a caregiver back from new immediate (ASAP) bookings when they have a CONFIRMED
   * scheduled visit starting soon (configurable via `booking.immediateLockBeforeConfirmedMinutes`).
   */
  private async assertNoImminentConfirmedVisit(
    db: { visit: PrismaService['visit'] },
    caregiverId: string,
    excludeBookingId?: string,
    message = 'This caregiver has an upcoming confirmed visit starting soon and cannot take an urgent booking right now',
  ): Promise<void> {
    const lockMinutes = await this.config.getNumber('booking.immediateLockBeforeConfirmedMinutes');
    const imminentWhere = imminentConfirmedVisitWhere(new Date(), lockMinutes);
    if (!imminentWhere) return;
    const upcoming = await db.visit.findMany({
      where: {
        ...imminentWhere,
        booking: {
          caregiverId,
          ...(excludeBookingId ? { id: { not: excludeBookingId } } : {}),
        },
      },
      take: 1,
      select: { id: true },
    });
    if (upcoming.length > 0) {
      throw new ConflictException(message);
    }
  }

  /** Ensure a caregiver has no live active visit (for ASAP requests) or overlapping committed visit on the slot. */
  private async assertCaregiverSlotOpen(
    db: { visit: PrismaService['visit'] },
    caregiverId: string,
    opts: {
      occurrences?: Date[];
      startDate?: Date | null;
      endDate?: Date | null;
      timeWindowStart?: string | null;
      timeWindowEnd?: string | null;
      isImmediate?: boolean;
      excludeBookingId?: string;
      isCaregiverActor?: boolean;
    },
  ): Promise<void> {
    if (opts.isImmediate && !opts.isCaregiverActor) {
      const liveVisit = await db.visit.findFirst({
        where: { status: { in: ACTIVE_VISIT_STATUSES }, booking: { caregiverId } },
        select: { id: true },
      });
      if (liveVisit) {
        throw new ConflictException(
          'This caregiver is currently on an active visit and cannot take an urgent booking right now',
        );
      }
    }
    const hasDates = (opts.occurrences && opts.occurrences.length > 0) || (opts.startDate && opts.endDate);
    if (hasDates && opts.timeWindowStart && opts.timeWindowEnd) {
      const scheduledDate =
        opts.occurrences && opts.occurrences.length > 0
          ? { in: opts.occurrences }
          : { gte: opts.startDate!, lte: opts.endDate! };
      const clash = await db.visit.findMany({
        where: {
          status: { in: COMMITTED_VISIT_STATUSES },
          booking: {
            caregiverId,
            ...(opts.excludeBookingId ? { id: { not: opts.excludeBookingId } } : {}),
          },
          scheduledDate,
          timeWindowStart: { lt: opts.timeWindowEnd },
          timeWindowEnd: { gt: opts.timeWindowStart },
        },
        take: 1,
        select: { id: true },
      });
      if (clash.length > 0) {
        throw new ConflictException(
          opts.isCaregiverActor
            ? 'This booking overlaps a visit you have already confirmed for that time'
            : 'This caregiver already has another confirmed visit overlapping your chosen time slot',
        );
      }
    }
    if (opts.isImmediate) {
      await this.assertNoImminentConfirmedVisit(
        db,
        caregiverId,
        opts.excludeBookingId,
        opts.isCaregiverActor
          ? 'You have an upcoming confirmed visit starting soon; honour it before accepting an urgent request'
          : undefined,
      );
    }
  }

  /** Immediate bookings require the caregiver to already be near the visit address. */
  private async assertCaregiverNearby(
    caregiver: { currentLat: Prisma.Decimal | null; currentLng: Prisma.Decimal | null },
    address: { latitude: Prisma.Decimal; longitude: Prisma.Decimal },
  ): Promise<void> {
    if (caregiver.currentLat === null || caregiver.currentLng === null) {
      throw new BadRequestException(
        'This caregiver has not shared a live location; immediate bookings need a nearby caregiver',
      );
    }
    const maxDistanceMeters = await this.config.getNumber('booking.immediateMaxDistanceMeters');
    const meters = distanceMeters(
      Number(caregiver.currentLat),
      Number(caregiver.currentLng),
      Number(address.latitude),
      Number(address.longitude),
    );
    if (meters > maxDistanceMeters) {
      throw new BadRequestException(
        `This caregiver is about ${Math.round(meters)} m away; immediate bookings require a caregiver within ${maxDistanceMeters} m`,
      );
    }
  }

  /** Caregivers cover their registered service cities in full (whole-city coverage). */
  private assertCaregiverCoversCity(
    serviceArea: unknown,
    city?: string | null,
  ): void {
    if (!city) return;
    const cities = (serviceArea as { cities?: string[] } | null | undefined)?.cities;
    if (!Array.isArray(cities) || cities.length === 0) return;
    if (!cities.includes(city)) {
      throw new BadRequestException('This caregiver does not serve your selected city');
    }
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

  /** FR-C6, FR-C7: create a single or recurring booking with per-occurrence visits. */
  async createCustomerBooking(user: AuthUser, dto: CreateBookingDto) {
    const startDate = toDateOnly(dto.startDate);
    const endDate = toDateOnly(dto.endDate);
    if (endDate < startDate) {
      throw new BadRequestException('endDate must be on or after startDate');
    }
    if (dto.timeWindowStart >= dto.timeWindowEnd) {
      throw new BadRequestException('timeWindowStart must be before timeWindowEnd');
    }
    if (dto.type === BookingType.RECURRING && (!dto.weekdays || dto.weekdays.length === 0)) {
      throw new BadRequestException('weekdays are required for a recurring booking');
    }
    if (dto.isImmediate && dto.type === BookingType.RECURRING) {
      throw new BadRequestException('Immediate bookings must be type SINGLE');
    }

    const [patient, address, caregiver] = await Promise.all([
      this.prisma.patientProfile.findFirst({
        where: { id: dto.patientId, ownerUserId: user.sub },
      }),
      this.prisma.address.findFirst({ where: { id: dto.addressId, userId: user.sub } }),
      this.prisma.caregiverProfile.findFirst({
        where: {
          id: dto.caregiverId,
          verificationStatus: 'APPROVED',
          user: { status: 'ACTIVE' },
        },
        include: { commissionRate: true },
      }),
    ]);
    if (!patient) {
      throw new NotFoundException('Patient profile not found');
    }
    if (!address) {
      throw new NotFoundException('Address not found');
    }
    if (!caregiver) {
      throw new NotFoundException('Caregiver not available');
    }
    const occurrences = expandOccurrences(
      startDate,
      endDate,
      dto.type ?? BookingType.SINGLE,
      dto.weekdays ?? [],
    );
    if (occurrences.length === 0) {
      throw new BadRequestException('The recurrence rule produces no visits');
    }
    const now = new Date();
    if (!dto.isImmediate && scheduledVisitInstant(occurrences[0]!, dto.timeWindowEnd) <= now) {
      throw new BadRequestException('Selected booking date and time window has already passed');
    }
    if (dto.isImmediate) {
      await this.assertCaregiverNearby(caregiver, address);
    }
    this.assertCaregiverCoversCity(caregiver.serviceArea, address.city);
    await this.assertCaregiverSlotOpen(this.prisma, caregiver.id, {
      occurrences,
      timeWindowStart: dto.timeWindowStart,
      timeWindowEnd: dto.timeWindowEnd,
      isImmediate: dto.isImmediate,
      excludeBookingId: dto.replaceExistingBookingId,
    });
    const respondWindowMinutes = await this.config.getNumber(
      dto.isImmediate ? 'booking.immediateRespondWindowMinutes' : 'booking.respondWindowMinutes',
    );
    const respondBy = new Date(now.getTime() + respondWindowMinutes * 60 * 1000);
    let rateSnapshot = caregiver.ratePerVisit;
    if (dto.offeredRate !== undefined) {
      const minAllowed = caregiver.minRatePerVisit ?? caregiver.ratePerVisit;
      if (dto.offeredRate < minAllowed) {
        throw new BadRequestException(
          'Offered fee cannot be less than the caregiver minimum fee',
        );
      }
      if (caregiver.maxRatePerVisit !== null && caregiver.maxRatePerVisit !== undefined && dto.offeredRate > caregiver.maxRatePerVisit) {
        throw new BadRequestException(
          'Offered fee cannot exceed the caregiver maximum fee',
        );
      }
      rateSnapshot = dto.offeredRate;
    }

    let promoId: string | null = null;
    let promoMaxUses: number | null = null;
    let discountAmount = 0;
    if (dto.promoCode) {
      const quote = await this.promos.quote(dto.promoCode, rateSnapshot, now, user.sub);
      promoId = quote.promo.id;
      promoMaxUses = (quote.promo as { maxUses?: number | null }).maxUses ?? null;
      discountAmount = quote.discountAmount;
    }

    let redeemedInTx = false;
    const { booking, replacedBooking } = await this.prisma.$transaction(async (tx) => {
      if (typeof (tx as { $executeRaw?: unknown }).$executeRaw === 'function') {
        await (tx as { $executeRaw: (q: TemplateStringsArray, ...v: unknown[]) => Promise<unknown> })
          .$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`cust:${user.sub}`}))`;
      }
      const db =
        typeof (tx.visit as { findFirst?: unknown } | undefined)?.findFirst === 'function'
          ? tx
          : this.prisma;

      const state = await this.loadCustomerBlockingState(db, user.sub, {
        type: dto.type ?? BookingType.SINGLE,
        occurrences,
        timeWindowStart: dto.timeWindowStart,
        timeWindowEnd: dto.timeWindowEnd,
        excludeBookingId: dto.replaceExistingBookingId,
      });
      if (state.hasUnpaidPayment) {
        throw new ConflictException({
          message: 'You have an unpaid visit balance. Complete payment before booking again.',
          code: 'UNPAID_VISIT_PENDING',
          details: { visitId: state.unpaidVisitId },
        });
      }
      if (state.blockedByLiveVisit) {
        throw new ConflictException({
          message:
            'You already have an active visit in progress or awaiting checkout completion. Complete it before creating another booking.',
          code: 'LIVE_VISIT_IN_PROGRESS',
          details: { visitId: state.liveVisitId },
        });
      }
      if (state.openCareRequest) {
        throw new ConflictException({
          message:
            'You already have an active live caregiver broadcast open. Wait for offers or cancel it before creating a direct booking.',
          code: 'OPEN_CARE_REQUEST_EXISTS',
          details: { careRequestId: state.openCareRequest.id },
        });
      }
      if (state.overlappingCustomerVisit) {
        throw new ConflictException({
          message:
            'You already have a scheduled visit in your active plan during that date and time window.',
          code: 'CUSTOMER_SCHEDULE_OVERLAP',
          details: { visitId: state.overlappingCustomerVisit.id },
        });
      }
      await this.assertUnderSameCaregiverCooldown(db, user.sub, caregiver.id);
      if (!dto.isImmediate && typeof (db.visit as { findFirst?: unknown } | undefined)?.findFirst === 'function') {
        const cgActive = await db.visit.findFirst({
          where: { status: { in: ACTIVE_VISIT_STATUSES }, booking: { caregiverId: caregiver.id } },
          select: { id: true },
        });
        if (cgActive) {
          throw new ConflictException(
            'This caregiver is currently on an active visit and cannot take a new booking right now',
          );
        }
      }

      let replaced: typeof state.existingRaw = null;
      if (state.existingRaw) {
        const existing = state.existingRaw;
        if (dto.replaceExistingBookingId !== existing.id) {
          throw new ConflictException({
            message:
              'You already have an open booking. Cancel it first or confirm replacing it to continue.',
            code: 'REPLACEABLE_BOOKING_EXISTS',
            details: { existingBooking: state.blockingBooking },
          });
        }
        await this.assertUnderDailyCancelLimit(db, user.sub);

        const cancelledExisting = await tx.booking.updateMany({
          where: { id: existing.id, status: { in: [BookingStatus.REQUESTED, BookingStatus.CONFIRMED] } },
          data: {
            status: BookingStatus.CANCELLED,
            cancelledAt: now,
            cancelledById: user.sub,
            cancelReason: 'Replaced by a new booking request',
          },
        });
        if (cancelledExisting?.count === 0) {
          throw new ConflictException('Your previous booking could no longer be replaced; please try again.');
        }
        await tx.visit.updateMany({
          where: { bookingId: existing.id, status: { in: ['REQUESTED', 'CONFIRMED'] } },
          data: { status: 'CANCELLED' },
        });
        const completedCount =
          typeof (tx.visit as { count?: unknown } | undefined)?.count === 'function'
            ? await tx.visit.count({ where: { bookingId: existing.id, status: VisitStatus.COMPLETED } })
            : 0;
        if (existing.promoCodeId && completedCount === 0) {
          await tx.promoCode.updateMany({
            where: { id: existing.promoCodeId, usesCount: { gt: 0 } },
            data: { usesCount: { decrement: 1 } },
          });
        }
        replaced = existing;
      }

      if (
        promoId &&
        typeof (tx as { promoCode?: { updateMany?: unknown } }).promoCode?.updateMany === 'function' &&
        typeof (this.promos as { redeemInTx?: unknown }).redeemInTx === 'function'
      ) {
        await (this.promos as { redeemInTx: (t: unknown, id: string, max: number | null) => Promise<void> }).redeemInTx(
          tx,
          promoId,
          promoMaxUses,
        );
        redeemedInTx = true;
      }

      const created = await tx.booking.create({
        data: {
          customerId: user.sub,
          patientId: dto.patientId,
          caregiverId: caregiver.id,
          addressId: dto.addressId,
          type: dto.type ?? BookingType.SINGLE,
          recurrenceRule:
            dto.type === BookingType.RECURRING
              ? { weekdays: dto.weekdays ?? [], startDate: dto.startDate, endDate: dto.endDate }
              : undefined,
          startDate,
          endDate,
          timeWindowStart: dto.timeWindowStart,
          timeWindowEnd: dto.timeWindowEnd,
          serviceType: caregiver.specialty,
          rateSnapshot,
          promoCodeId: promoId,
          discountAmount,
          respondBy,
          isImmediate: dto.isImmediate ?? false,
          status: BookingStatus.REQUESTED,
        },
      });
      await tx.visit.createMany({
        data: occurrences.map((date) => ({
          bookingId: created.id,
          scheduledDate: date,
          timeWindowStart: dto.timeWindowStart,
          timeWindowEnd: dto.timeWindowEnd,
          status: 'REQUESTED' as const,
        })),
      });
      return { booking: created, replacedBooking: replaced };
    });

    if (replacedBooking) {
      await this.audit.log({
        actorId: user.sub,
        action: 'booking.replaced',
        entityType: 'Booking',
        entityId: replacedBooking.id,
        metadata: { replacedByBookingId: booking.id },
      });
      const oldCaregiverUserId = replacedBooking.caregiver?.userId;
      if (oldCaregiverUserId) {
        const oldSlot = formatBookingSlot(
          replacedBooking.startDate,
          replacedBooking.timeWindowStart,
          replacedBooking.timeWindowEnd,
        );
        const oldService = formatServiceLabel(replacedBooking.serviceType);
        await this.notifications.notify({
          userId: oldCaregiverUserId,
          event: 'booking.cancelled',
          payload: { bookingId: replacedBooking.id },
          message: oldSlot
            ? `${oldService} for ${oldSlot} was cancelled by the customer.`
            : `${oldService} was cancelled by the customer.`,
        });
      }
      this.bookingChanged(
        replacedBooking.id,
        'cancelled',
        BookingStatus.CANCELLED,
        user.sub,
        oldCaregiverUserId,
      );
    }

    if (promoId && !redeemedInTx) {
      await this.promos.redeem(promoId);
    }

    await this.audit.log({
      actorId: user.sub,
      action: 'booking.created',
      entityType: 'Booking',
      entityId: booking.id,
      metadata: {
        visits: occurrences.length,
        caregiverId: caregiver.id,
        discountAmount,
        ...(replacedBooking ? { replacedBookingId: replacedBooking.id } : {}),
      },
    });
    const slot = formatBookingSlot(startDate, dto.timeWindowStart, dto.timeWindowEnd);
    const service = formatServiceLabel(caregiver.specialty);
    const reqMsg = slot
      ? `New ${service} request for ${patient.name} on ${slot}. Please respond before it expires.`
      : `New ${service} request for ${patient.name}. Please respond before it expires.`;
    await this.notifications.notify({
      userId: caregiver.userId,
      event: 'booking.requested',
      payload: { bookingId: booking.id, visits: occurrences.length },
      message: reqMsg,
    });
    this.bookingChanged(booking.id, 'created', BookingStatus.REQUESTED, user.sub, caregiver.userId);
    return this.getBooking(booking.id);
  }

  private async loadCustomerBlockingState(
    db: {
      booking: PrismaService['booking'];
      visit: PrismaService['visit'];
      payment?: PrismaService['payment'];
      careRequest?: PrismaService['careRequest'];
    },
    customerId: string,
    candidate?: {
      type?: BookingType;
      occurrences?: Date[];
      timeWindowStart?: string;
      timeWindowEnd?: string;
      excludeBookingId?: string;
    },
  ) {
    const unpaidPayment = db.payment?.findFirst
      ? await db.payment.findFirst({
          where: {
            status: { in: ['PENDING', 'FAILED'] },
            visit: {
              status: { in: [VisitStatus.CHECKED_OUT, VisitStatus.COMPLETED] },
              booking: { customerId },
              payments: { none: { status: PaymentStatus.PAID } },
            },
          },
          select: { visitId: true },
        })
      : null;
    const unpaidWithoutRow =
      !unpaidPayment && typeof (db.visit as { findMany?: unknown } | undefined)?.findMany === 'function'
        ? await db.visit
            .findMany({
              where: {
                status: { in: [VisitStatus.CHECKED_OUT, VisitStatus.COMPLETED] },
                booking: { customerId },
                payments: { none: { status: PaymentStatus.PAID } },
              },
              take: 1,
              select: { id: true },
            })
            .then((rows) => rows?.[0])
            .catch(() => null)
        : null;
    const unpaidVisitIdResolved = unpaidPayment?.visitId ?? unpaidWithoutRow?.id ?? null;

    const liveVisit = await db.visit.findFirst({
      where: {
        status: { in: ACTIVE_VISIT_STATUSES },
        booking: { customerId },
      },
      select: { id: true, bookingId: true, status: true },
    });

    const openCareRequest =
      typeof db.careRequest?.findFirst === 'function'
        ? await db.careRequest.findFirst({
            where: {
              customerId,
              status: 'OPEN',
              expiresAt: { gt: new Date() },
            },
            select: { id: true, specialty: true, offeredRate: true, expiresAt: true },
          })
        : null;

    const allowRegularCoexistence = candidate?.type !== BookingType.RECURRING;
    const blockingBookingWhere: Prisma.BookingWhereInput = allowRegularCoexistence
      ? {
          customerId,
          OR: [
            { status: BookingStatus.REQUESTED },
            { ...ACTIVE_BOOKING_WHERE, type: { not: BookingType.RECURRING } },
          ],
        }
      : {
          customerId,
          OR: [{ status: BookingStatus.REQUESTED }, ACTIVE_BOOKING_WHERE],
        };

    const existingRaw = await db.booking.findFirst({
      where: blockingBookingWhere,
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        status: true,
        type: true,
        serviceType: true,
        startDate: true,
        endDate: true,
        timeWindowStart: true,
        timeWindowEnd: true,
        isImmediate: true,
        promoCodeId: true,
        caregiverId: true,
        caregiver: { select: { userId: true, user: { select: { fullName: true } } } },
        patient: { select: { name: true } },
        visits: { select: { id: true, status: true } },
      },
    });

    const regularPlanRaw = allowRegularCoexistence
      ? await db.booking.findFirst({
          where: {
            customerId,
            type: BookingType.RECURRING,
            ...ACTIVE_BOOKING_WHERE,
          },
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            serviceType: true,
            startDate: true,
            endDate: true,
            timeWindowStart: true,
            timeWindowEnd: true,
            caregiver: { select: { user: { select: { fullName: true } } } },
          },
        })
      : null;

    let overlappingCustomerVisit: { id: string } | null = null;
    if (
      candidate?.occurrences &&
      candidate.occurrences.length > 0 &&
      candidate.timeWindowStart &&
      candidate.timeWindowEnd
    ) {
      overlappingCustomerVisit = await db.visit.findFirst({
        where: {
          status: { in: [VisitStatus.REQUESTED, ...COMMITTED_VISIT_STATUSES] },
          booking: {
            customerId,
            ...(candidate.excludeBookingId ? { id: { not: candidate.excludeBookingId } } : {}),
            status: { in: [BookingStatus.REQUESTED, BookingStatus.CONFIRMED] },
          },
          scheduledDate: { in: candidate.occurrences },
          timeWindowStart: { lt: candidate.timeWindowEnd },
          timeWindowEnd: { gt: candidate.timeWindowStart },
        },
        select: { id: true },
      });
    }

    const existingHasLiveVisit = Boolean(
      existingRaw?.visits?.some((v) => ACTIVE_VISIT_STATUSES.includes(v.status)),
    );
    const blockingBooking = existingRaw
      ? {
          id: existingRaw.id,
          status: existingRaw.status,
          type: existingRaw.type,
          serviceType: existingRaw.serviceType,
          caregiverName: existingRaw.caregiver?.user?.fullName?.trim() || null,
          patientName: existingRaw.patient?.name ?? 'Patient',
          startDate: existingRaw.startDate instanceof Date ? existingRaw.startDate.toISOString().slice(0, 10) : String(existingRaw.startDate ?? ''),
          endDate: existingRaw.endDate instanceof Date ? existingRaw.endDate.toISOString().slice(0, 10) : String(existingRaw.endDate ?? ''),
          timeWindowStart: existingRaw.timeWindowStart,
          timeWindowEnd: existingRaw.timeWindowEnd,
          isImmediate: existingRaw.isImmediate,
          hasLiveVisit: existingHasLiveVisit,
        }
      : null;

    const regularPlan =
      regularPlanRaw && regularPlanRaw.id !== existingRaw?.id
        ? {
            id: regularPlanRaw.id,
            serviceType: regularPlanRaw.serviceType,
            caregiverName: regularPlanRaw.caregiver?.user?.fullName?.trim() || null,
            startDate:
              regularPlanRaw.startDate instanceof Date
                ? regularPlanRaw.startDate.toISOString().slice(0, 10)
                : String(regularPlanRaw.startDate ?? ''),
            endDate:
              regularPlanRaw.endDate instanceof Date
                ? regularPlanRaw.endDate.toISOString().slice(0, 10)
                : String(regularPlanRaw.endDate ?? ''),
            timeWindowStart: regularPlanRaw.timeWindowStart,
            timeWindowEnd: regularPlanRaw.timeWindowEnd,
          }
        : null;

    return {
      hasUnpaidPayment: Boolean(unpaidVisitIdResolved),
      unpaidVisitId: unpaidVisitIdResolved,
      blockedByLiveVisit: Boolean(liveVisit) || existingHasLiveVisit,
      liveVisitId: liveVisit?.id ?? existingRaw?.visits?.find((v) => ACTIVE_VISIT_STATUSES.includes(v.status))?.id,
      liveBookingId: liveVisit?.bookingId ?? (existingHasLiveVisit ? existingRaw?.id : undefined),
      openCareRequest,
      overlappingCustomerVisit,
      blockingBooking,
      regularPlan,
      existingRaw,
    };
  }

  private async assertUnderDailyCancelLimit(
    db: { booking: PrismaService['booking'] },
    customerId: string,
  ): Promise<void> {
    if (typeof db.booking?.count !== 'function') return;
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const cancels24h = await db.booking.count({
      where: {
        customerId,
        cancelledById: customerId,
        status: BookingStatus.CANCELLED,
        cancelledAt: { gte: since },
      },
    });
    if (cancels24h >= MAX_CUSTOMER_CANCELS_PER_24H) {
      throw new BadRequestException(
        'Cancellation limit reached for today. Please wait 24 hours or contact support before cancelling again.',
      );
    }
  }

  private async assertUnderSameCaregiverCooldown(
    db: { booking: PrismaService['booking'] },
    customerId: string,
    caregiverId: string,
  ): Promise<void> {
    if (typeof db.booking?.count !== 'function') return;
    const since = new Date(Date.now() - SAME_CAREGIVER_CANCEL_COOLDOWN_MINUTES * 60_000);
    const recentSameCgCancel = await db.booking.count({
      where: {
        customerId,
        caregiverId,
        cancelledById: customerId,
        status: BookingStatus.CANCELLED,
        cancelledAt: { gte: since },
      },
    });
    if (recentSameCgCancel > 0) {
      throw new BadRequestException(
        'You recently cancelled a booking with this caregiver. Please wait 30 minutes before requesting the same caregiver again, or choose another caregiver.',
      );
    }
  }

  async getCustomerBookingGuard(user: AuthUser) {
    const {
      hasUnpaidPayment,
      unpaidVisitId,
      blockedByLiveVisit,
      liveVisitId,
      liveBookingId,
      openCareRequest,
      blockingBooking,
      regularPlan,
    } = await this.loadCustomerBlockingState(this.prisma, user.sub, { type: BookingType.SINGLE });
    return {
      hasUnpaidPayment,
      unpaidVisitId: unpaidVisitId ?? null,
      blockedByLiveVisit,
      liveVisitId: liveVisitId ?? null,
      liveBookingId: liveBookingId ?? null,
      openCareRequest: openCareRequest ?? null,
      blockingBooking,
      regularPlan: regularPlan ?? null,
    };
  }

  private bookingInclude() {
    return {
      visits: {
        orderBy: { scheduledDate: 'asc' as const },
        // Lets the booking list flag/preview a visit note without inferring it
        // from status (a visit can be COMPLETED without a note on old data).
        include: { note: { select: { summary: true, submittedAt: true } } },
      },
      patient: { select: { id: true, name: true, relationship: true } },
      address: true,
      caregiver: {
        select: {
          id: true,
          specialty: true,
          userId: true,
          // No raw license number in customer/caregiver-facing booking responses (privacy).
          licenseBody: true,
          ratingAverage: true,
          ratingCount: true,
          // Legacy portraits live on the caregiver profile row, newer ones on
          // the user row. Select both so either source can be presented.
          photoKey: true,
          user: { select: { fullName: true, photoKey: true } },
        },
      },
      prescriptions: {
        orderBy: { createdAt: 'desc' as const },
        select: {
          id: true,
          mimeType: true,
          sizeBytes: true,
          createdAt: true,
          uploadedById: true,
          fileKey: true,
        },
      },
    } satisfies Prisma.BookingInclude;
  }

  /** Completed visits this caregiver has already done for this customer's family, excluding this booking. */
  private async priorVisitsWithCaregiver(
    customerId: string,
    caregiverId: string,
    excludeBookingId: string,
  ): Promise<number> {
    return this.prisma.visit.count({
      where: {
        status: VisitStatus.COMPLETED,
        booking: { customerId, caregiverId, id: { not: excludeBookingId } },
      },
    });
  }

  /**
   * Prescriptions carry a viewable `url` (the internal storage key is not
   * exposed), and `priorVisitsWithCaregiver` surfaces how many completed
   * visits this caregiver already has with this customer's family. Each visit
   * gets `hasNote` so the list can flag/preview a note without inferring it
   * from status.
   */
  private async presentBooking<
    T extends {
      id: string;
      customerId: string;
      caregiverId: string;
      caregiver?: { photoKey?: string | null; user?: { photoKey?: string | null } } | null;
      prescriptions: Array<{ fileKey: string }>;
      visits?: Array<{ note: { summary: string; submittedAt: Date } | null }>;
    },
  >(booking: T) {
    const [prescriptions, priorVisitsWithCaregiver] = await Promise.all([
      Promise.all(
        booking.prescriptions.map(async ({ fileKey, ...rest }) => {
          const { url } = await withFileUrl(this.storage, { fileKey });
          return { ...rest, url };
        }),
      ),
      this.priorVisitsWithCaregiver(booking.customerId, booking.caregiverId, booking.id),
    ]);
    const visits = booking.visits?.map((visit) => ({ ...visit, hasNote: visit.note !== null }));
    // Caregiver portrait for booking cards on web + both apps (key stays in DB).
    // Prefer the mirrored user key, fall back to the legacy caregiver-profile key.
    const photoKey = booking.caregiver?.user?.photoKey ?? booking.caregiver?.photoKey;
    const caregiver = photoKey
      ? { ...booking.caregiver, photoUrl: (await withFileUrl(this.storage, { fileKey: photoKey })).url }
      : booking.caregiver;
    return { ...booking, caregiver, prescriptions, priorVisitsWithCaregiver, ...(visits ? { visits } : {}) };
  }

  async getBooking(id: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { id },
      include: this.bookingInclude(),
    });
    if (!booking) {
      throw new NotFoundException('Booking not found');
    }
    return this.presentBooking(booking);
  }

  async listCustomer(user: AuthUser, query: ListBookingsQueryDto): Promise<Paginated<unknown>> {
    const where: Prisma.BookingWhereInput = {
      AND: [
        { customerId: user.sub },
        query.status ? { status: query.status } : {},
        bookingGroupWhere(query.group),
        bookingSearchWhere(query.q, 'customer'),
      ],
    };
    const [total, items] = await this.prisma.$transaction([
      this.prisma.booking.count({ where }),
      this.prisma.booking.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (query.page - 1) * query.limit,
        take: query.limit,
        include: { visits: { orderBy: { scheduledDate: 'asc' } } },
      }),
    ]);
    const withGroup = items.map((booking) => ({ ...booking, derivedStatus: derivedBookingGroup(booking) }));
    return paginate(withGroup, query.page, query.limit, total);
  }

  async getCustomerBooking(user: AuthUser, id: string) {
    const booking = await this.prisma.booking.findFirst({
      where: { id, customerId: user.sub },
      include: this.bookingInclude(),
    });
    if (!booking) {
      throw new NotFoundException('Booking not found');
    }
    return this.presentBooking(booking);
  }

  /** FR-C5: attach a doctor's prescription / care-plan document to a booking. */
  async uploadPrescription(
    user: AuthUser,
    bookingId: string,
    file: { originalname: string; mimetype: string; buffer: Buffer },
  ) {
    const booking = await this.prisma.booking.findFirst({
      where: { id: bookingId, customerId: user.sub },
      select: {
        id: true,
        status: true,
        caregiver: { select: { userId: true } },
      },
    });
    if (!booking) {
      throw new NotFoundException('Booking not found');
    }
    if (booking.status === BookingStatus.CANCELLED || booking.status === BookingStatus.DECLINED) {
      throw new BadRequestException('Cannot attach documents to a closed booking');
    }
    if (!file?.buffer) {
      throw new BadRequestException('Prescription file is required');
    }
    this.storage.validateUpload(file.mimetype, file.buffer.length);
    const stored = await this.storage.put(
      `bookings/${bookingId}/prescriptions`,
      file.originalname,
      file.buffer,
      file.mimetype,
    );
    const doc = await this.prisma.prescriptionDocument.create({
      data: {
        bookingId,
        uploadedById: user.sub,
        fileKey: stored.fileKey,
        mimeType: stored.mimeType,
        sizeBytes: stored.sizeBytes,
      },
    });
    await this.audit.log({
      actorId: user.sub,
      action: 'prescription.uploaded',
      entityType: 'PrescriptionDocument',
      entityId: doc.id,
      metadata: { bookingId },
    });
    await this.notifications.notify({
      userId: booking.caregiver.userId,
      event: 'booking.prescription.uploaded',
      payload: { bookingId, documentId: doc.id },
    });
    this.bookingChanged(bookingId, 'prescription_uploaded', booking.status, user.sub, booking.caregiver.userId);
    return {
      id: doc.id,
      bookingId: doc.bookingId,
      mimeType: doc.mimeType,
      sizeBytes: doc.sizeBytes,
      createdAt: doc.createdAt,
      url: (await withFileUrl(this.storage, doc)).url,
    };
  }

  /** Signed URL to view a prescription; visible to the owning customer and assigned caregiver. */
  async prescriptionUrl(user: AuthUser, bookingId: string, documentId: string) {
    const booking = await this.prisma.booking.findFirst({
      where: { id: bookingId },
      select: { customerId: true, caregiverId: true },
    });
    if (!booking) {
      throw new NotFoundException('Booking not found');
    }
    const caregiverId = await this.caregiverProfileId(user).catch(() => null);
    const isCustomer = booking.customerId === user.sub;
    const isCaregiver = caregiverId !== null && booking.caregiverId === caregiverId;
    if (!isCustomer && !isCaregiver && user.role !== UserRole.ADMIN) {
      throw new NotFoundException('Prescription not found');
    }
    const doc = await this.prisma.prescriptionDocument.findFirst({
      where: { id: documentId, bookingId },
    });
    if (!doc) {
      throw new NotFoundException('Prescription not found');
    }
    return { url: await this.storage.presignedGet(doc.fileKey), mimeType: doc.mimeType };
  }

  async listCaregiver(user: AuthUser, query: ListBookingsQueryDto): Promise<Paginated<unknown>> {
    const caregiverId = await this.caregiverProfileId(user);
    const where: Prisma.BookingWhereInput = {
      AND: [
        { caregiverId },
        query.status ? { status: query.status } : {},
        bookingGroupWhere(query.group),
        bookingSearchWhere(query.q, 'caregiver'),
      ],
    };
    const [total, items] = await this.prisma.$transaction([
      this.prisma.booking.count({ where }),
      this.prisma.booking.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (query.page - 1) * query.limit,
        take: query.limit,
        include: {
          patient: { select: { id: true, name: true, relationship: true } },
          address: true,
          visits: { orderBy: { scheduledDate: 'asc' } },
        },
      }),
    ]);
    // "Returning customer": completed visits with this customer on their other bookings.
    const priorCounts = await this.priorVisitsByCustomer(
      caregiverId,
      items.map((b) => b.customerId),
    );
    const presented = items.map((booking) => ({
      ...booking,
      derivedStatus: derivedBookingGroup(booking),
      priorVisitsWithCaregiver: Math.max(
        0,
        (priorCounts.get(booking.customerId) ?? 0) -
          booking.visits.filter((v) => v.status === VisitStatus.COMPLETED).length,
      ),
    }));
    return paginate(presented, query.page, query.limit, total);
  }

  /** Completed visits per customer for one caregiver, in one grouped query (all of their bookings). */
  private async priorVisitsByCustomer(caregiverId: string, customerIds: string[]): Promise<Map<string, number>> {
    const unique = [...new Set(customerIds)];
    if (unique.length === 0) return new Map();
    const bookings = await this.prisma.booking.findMany({
      where: { caregiverId, customerId: { in: unique } },
      select: {
        customerId: true,
        _count: { select: { visits: { where: { status: VisitStatus.COMPLETED } } } },
      },
    });
    const counts = new Map<string, number>();
    for (const b of bookings) {
      counts.set(b.customerId, (counts.get(b.customerId) ?? 0) + b._count.visits);
    }
    return counts;
  }

  /** FR-CG5: accept a requested booking; all pending visits become CONFIRMED. */
  async accept(user: AuthUser, id: string) {
    const caregiverId = await this.caregiverProfileId(user);
    const booking = await this.prisma.booking.findFirst({ where: { id, caregiverId } });
    if (!booking) {
      throw new NotFoundException('Booking not found');
    }
    if (booking.status !== BookingStatus.REQUESTED) {
      throw new BadRequestException('Only requested bookings can be accepted');
    }
    if (booking.respondBy && new Date(booking.respondBy).getTime() <= Date.now()) {
      throw new ConflictException('This booking request has expired');
    }
    const activeVisit = await this.prisma.visit.findFirst({
      where: { status: { in: ACTIVE_VISIT_STATUSES }, booking: { caregiverId } },
      select: { id: true },
    });
    if (activeVisit) {
      throw new BadRequestException(
        'You have an active visit or pending checkout note/payment; complete it before accepting another booking',
      );
    }
    const recurringRule = booking.recurrenceRule as { weekdays?: number[] } | null | undefined;
    const occurrences =
      booking.type === BookingType.RECURRING &&
      booking.startDate &&
      booking.endDate &&
      Array.isArray(recurringRule?.weekdays) &&
      recurringRule.weekdays.length > 0
        ? expandOccurrences(
            new Date(booking.startDate),
            new Date(booking.endDate),
            BookingType.RECURRING,
            recurringRule.weekdays,
          )
        : undefined;
    const slotCheckOpts = {
      occurrences,
      startDate: booking.startDate,
      endDate: booking.endDate,
      timeWindowStart: booking.timeWindowStart,
      timeWindowEnd: booking.timeWindowEnd,
      isImmediate: booking.isImmediate,
      excludeBookingId: id,
      isCaregiverActor: true,
    };
    await this.assertCaregiverSlotOpen(this.prisma, caregiverId, slotCheckOpts);
    // Confirm only if the booking is STILL requested, so an in-flight expiry sweep that
    // already declined it cannot be silently overwritten (and vice-versa).
    const confirmed = await this.prisma.$transaction(async (tx) => {
      if (typeof (tx as { $executeRaw?: unknown }).$executeRaw === 'function') {
        await (tx as { $executeRaw: (q: TemplateStringsArray, ...v: unknown[]) => Promise<unknown> })
          .$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`cg:${caregiverId}`}))`;
      }
      if (typeof (tx.visit as { findFirst?: unknown } | undefined)?.findFirst === 'function') {
        const liveInTx = await tx.visit.findFirst({
          where: { status: { in: ACTIVE_VISIT_STATUSES }, booking: { caregiverId } },
          select: { id: true },
        });
        if (liveInTx) {
          throw new BadRequestException(
            'You have an active visit or pending checkout note/payment; complete it before accepting another booking',
          );
        }
      }
      if (typeof (tx.visit as { findMany?: unknown } | undefined)?.findMany === 'function') {
        await this.assertCaregiverSlotOpen(tx as { visit: PrismaService['visit'] }, caregiverId, slotCheckOpts);
      }
      const res = await tx.booking.updateMany({
        where: {
          id,
          status: BookingStatus.REQUESTED,
          ...(booking.respondBy ? { respondBy: { gt: new Date() } } : {}),
        },
        data: { status: BookingStatus.CONFIRMED },
      });
      if (res?.count === 0) {
        return false;
      }
      await tx.visit.updateMany({
        where: { bookingId: id, status: 'REQUESTED' },
        data: { status: 'CONFIRMED' },
      });
      return true;
    });
    if (!confirmed) {
      throw new ConflictException('This booking is no longer open to accept');
    }
    await this.audit.log({
      actorId: user.sub,
      action: 'booking.accepted',
      entityType: 'Booking',
      entityId: id,
    });
    const detail = await this.getBooking(id);
    const cgName = detail.caregiver?.user?.fullName?.trim() || 'Your caregiver';
    const service = formatServiceLabel(detail.serviceType ?? booking.serviceType);
    const slot = formatBookingSlot(
      detail.startDate ?? booking.startDate,
      detail.timeWindowStart ?? booking.timeWindowStart,
      detail.timeWindowEnd ?? booking.timeWindowEnd,
    );
    const confirmMsg = slot
      ? `${cgName} accepted your ${service} for ${slot}.`
      : `${cgName} accepted your ${service}.`;
    await this.notifyCustomer(
      booking.customerId,
      'booking.confirmed',
      { bookingId: id },
      confirmMsg,
    );
    this.bookingChanged(id, 'accepted', BookingStatus.CONFIRMED, booking.customerId, user.sub);
    return detail;
  }

  async decline(user: AuthUser, id: string, dto: RejectBookingDto) {
    const caregiverId = await this.caregiverProfileId(user);
    const booking = await this.prisma.booking.findFirst({ where: { id, caregiverId } });
    if (!booking) {
      throw new NotFoundException('Booking not found');
    }
    if (booking.status !== BookingStatus.REQUESTED) {
      throw new BadRequestException('Only requested bookings can be declined');
    }
    const declined = await this.prisma.$transaction(async (tx) => {
      const res = await tx.booking.updateMany({
        where: { id, status: BookingStatus.REQUESTED },
        data: {
          status: BookingStatus.DECLINED,
          cancelledAt: new Date(),
          cancelledById: user.sub,
          cancelReason: dto.reason ?? null,
        },
      });
      if (res?.count === 0) {
        return false;
      }
      await tx.visit.updateMany({
        where: { bookingId: id, status: { in: ['REQUESTED', 'CONFIRMED'] } },
        data: { status: 'DECLINED' },
      });
      // No visit will happen — return the one-time promo redemption.
      if (booking.promoCodeId) {
        await tx.promoCode.updateMany({
          where: { id: booking.promoCodeId, usesCount: { gt: 0 } },
          data: { usesCount: { decrement: 1 } },
        });
      }
      return true;
    });
    if (!declined) {
      throw new ConflictException('This booking is no longer open to decline');
    }
    await this.audit.log({
      actorId: user.sub,
      action: 'booking.declined',
      entityType: 'Booking',
      entityId: id,
      metadata: { reason: dto.reason ?? null },
    });
    const detail = await this.getBooking(id);
    const cgName = detail.caregiver?.user?.fullName?.trim() || 'The caregiver';
    const service = formatServiceLabel(detail.serviceType ?? booking.serviceType);
    const slot = formatBookingSlot(
      detail.startDate ?? booking.startDate,
      detail.timeWindowStart ?? booking.timeWindowStart,
      detail.timeWindowEnd ?? booking.timeWindowEnd,
    );
    const reason = dto.reason?.trim();
    const declineMsg = `${cgName} declined your ${service}${slot ? ` for ${slot}` : ''}.${reason ? ` Reason: ${reason}` : ' You can book another available caregiver.'}`;
    await this.notifyCustomer(
      booking.customerId,
      'booking.declined',
      { bookingId: id },
      declineMsg,
    );
    this.bookingChanged(id, 'declined', BookingStatus.DECLINED, booking.customerId, user.sub);
    await this.caregivers.recordStrike(caregiverId, 'DECLINED', id);
    return detail;
  }

  /**
   * Caregiver emergency cancellation of a previously CONFIRMED booking before travel starts.
   * Frees the customer immediately to rebook, while recording a strike so caregivers cannot
   * casually drop confirmed appointments for higher-paying or urgent requests.
   */
  async cancelCaregiver(user: AuthUser, id: string, dto: CancelBookingDto) {
    const caregiverId = await this.caregiverProfileId(user);
    const booking = await this.prisma.booking.findFirst({ where: { id, caregiverId } });
    if (!booking) {
      throw new NotFoundException('Booking not found');
    }
    if (booking.status !== BookingStatus.CONFIRMED) {
      throw new BadRequestException('Only confirmed bookings can be cancelled by the caregiver');
    }
    const blockingVisit = await this.prisma.visit.findFirst({
      where: {
        bookingId: id,
        status: { in: [...ACTIVE_VISIT_STATUSES, VisitStatus.COMPLETED] },
      },
      select: { id: true },
    });
    if (blockingVisit) {
      throw new BadRequestException(
        'Cannot cancel a booking once a visit is in progress, completed, or awaiting checkout',
      );
    }
    const cancelled = await this.prisma.$transaction(async (tx) => {
      const res = await tx.booking.updateMany({
        where: { id, status: BookingStatus.CONFIRMED },
        data: {
          status: BookingStatus.CANCELLED,
          cancelledAt: new Date(),
          cancelledById: user.sub,
          cancelReason: dto.reason ?? 'Cancelled by caregiver',
        },
      });
      if (res?.count === 0) {
        return false;
      }
      await tx.visit.updateMany({
        where: { bookingId: id, status: { in: ['REQUESTED', 'CONFIRMED'] } },
        data: { status: 'CANCELLED' },
      });
      if (booking.promoCodeId) {
        await tx.promoCode.updateMany({
          where: { id: booking.promoCodeId, usesCount: { gt: 0 } },
          data: { usesCount: { decrement: 1 } },
        });
      }
      return true;
    });
    if (!cancelled) {
      throw new ConflictException('This booking can no longer be cancelled');
    }
    await this.audit.log({
      actorId: user.sub,
      action: 'booking.cancelled_by_caregiver',
      entityType: 'Booking',
      entityId: id,
      metadata: { reason: dto.reason ?? null },
    });
    const detail = await this.getBooking(id);
    const cgName = detail.caregiver?.user?.fullName?.trim() || 'Your caregiver';
    const service = formatServiceLabel(detail.serviceType ?? booking.serviceType);
    const slot = formatBookingSlot(
      detail.startDate ?? booking.startDate,
      detail.timeWindowStart ?? booking.timeWindowStart,
      detail.timeWindowEnd ?? booking.timeWindowEnd,
    );
    const reason = dto.reason?.trim();
    const cancelMsg = `${cgName} cancelled your ${service}${slot ? ` for ${slot}` : ''}.${reason ? ` Reason: ${reason}` : ''} You can now book another caregiver.`;
    await this.notifyCustomer(
      booking.customerId,
      'booking.cancelled',
      { bookingId: id },
      cancelMsg,
    );
    this.bookingChanged(id, 'cancelled', BookingStatus.CANCELLED, booking.customerId, user.sub);
    await this.caregivers.recordStrike(caregiverId, 'DECLINED', id, {
      actorId: user.sub,
      note: reason
        ? `Cancelled confirmed booking: ${reason}`
        : 'Cancelled confirmed booking',
    });
    return detail;
  }

  /** FR-C13 (gap-fill): cancel a booking that has not started. */
  async cancelCustomer(user: AuthUser, id: string, dto: CancelBookingDto) {
    const booking = await this.prisma.booking.findFirst({
      where: { id, customerId: user.sub },
    });
    if (!booking) {
      throw new NotFoundException('Booking not found');
    }
    if (booking.status !== BookingStatus.REQUESTED && booking.status !== BookingStatus.CONFIRMED) {
      throw new BadRequestException('Only requested or confirmed bookings can be cancelled');
    }
    const activeVisit = await this.prisma.visit.findFirst({
      where: { bookingId: id, status: { in: ACTIVE_VISIT_STATUSES } },
      select: { id: true },
    });
    if (activeVisit) {
      throw new BadRequestException(
        'Cannot cancel a booking once the caregiver is on the way or the visit has started',
      );
    }
    if (booking.status === BookingStatus.CONFIRMED) {
      const noticeMinutes = await this.config.getNumber('booking.cancelNoticeMinutes').catch(() => 0);
      if (noticeMinutes > 0) {
        const nextVisit = await this.prisma.visit.findFirst({
          where: { bookingId: id, status: VisitStatus.CONFIRMED },
          orderBy: [{ scheduledDate: 'asc' }, { timeWindowStart: 'asc' }],
          select: { scheduledDate: true, timeWindowStart: true, timeWindowEnd: true },
        });
        const vDate = nextVisit?.scheduledDate ?? booking.startDate;
        const vStart = nextVisit?.timeWindowStart ?? booking.timeWindowStart;
        const vEnd = nextVisit?.timeWindowEnd ?? booking.timeWindowEnd;
        if (vDate && vStart && vEnd) {
          const nowMs = Date.now();
          const startMs = scheduledVisitInstant(new Date(vDate), vStart).getTime();
          const endMs = scheduledVisitInstant(new Date(vDate), vEnd).getTime();
          if (endMs > nowMs && startMs - noticeMinutes * 60_000 <= nowMs) {
            throw new BadRequestException(
              'Cannot cancel a confirmed booking within the required notice window before it starts',
            );
          }
        }
      }
    }
    await this.assertUnderDailyCancelLimit(this.prisma, user.sub);
    const cancelled = await this.prisma.$transaction(async (tx) => {
      if (typeof (tx as { $executeRaw?: unknown }).$executeRaw === 'function') {
        await (tx as { $executeRaw: (q: TemplateStringsArray, ...v: unknown[]) => Promise<unknown> })
          .$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`cust:${user.sub}`})), pg_advisory_xact_lock(hashtext(${`cg:${booking.caregiverId}`}))`;
      }
      const res = await tx.booking.updateMany({
        where: { id, status: { in: [BookingStatus.REQUESTED, BookingStatus.CONFIRMED] } },
        data: {
          status: BookingStatus.CANCELLED,
          cancelledAt: new Date(),
          cancelledById: user.sub,
          cancelReason: dto.reason ?? null,
        },
      });
      if (res?.count === 0) {
        return false;
      }
      await tx.visit.updateMany({
        where: { bookingId: id, status: { in: ['REQUESTED', 'CONFIRMED'] } },
        data: { status: 'CANCELLED' },
      });
      // Return promo credit only when zero visits completed/paid on this booking.
      const completedVisitCount =
        typeof (tx.visit as { count?: unknown } | undefined)?.count === 'function'
          ? await tx.visit.count({ where: { bookingId: id, status: VisitStatus.COMPLETED } })
          : 0;
      const paidPaymentCount =
        typeof (tx as { payment?: { count?: unknown } }).payment?.count === 'function'
          ? await (tx as { payment: { count: PrismaService['payment']['count'] } }).payment.count({
              where: { status: PaymentStatus.PAID, visit: { bookingId: id } },
            })
          : 0;
      if (booking.promoCodeId && completedVisitCount === 0 && paidPaymentCount === 0) {
        await tx.promoCode.updateMany({
          where: { id: booking.promoCodeId, usesCount: { gt: 0 } },
          data: { usesCount: { decrement: 1 } },
        });
      }
      return true;
    });
    if (!cancelled) {
      throw new ConflictException('This booking can no longer be cancelled');
    }
    await this.audit.log({
      actorId: user.sub,
      action: 'booking.cancelled',
      entityType: 'Booking',
      entityId: id,
      metadata: { reason: dto.reason ?? null },
    });
    const profile = await this.prisma.caregiverProfile.findUnique({
      where: { id: booking.caregiverId },
      select: { userId: true },
    });
    if (profile) {
      const service = formatServiceLabel(booking.serviceType);
      const slot = formatBookingSlot(booking.startDate, booking.timeWindowStart, booking.timeWindowEnd);
      await this.notifications.notify({
        userId: profile.userId,
        event: 'booking.cancelled',
        payload: { bookingId: id },
        message: slot
          ? `${service} for ${slot} was cancelled by the customer.`
          : `${service} was cancelled by the customer.`,
      });
    }
    this.bookingChanged(id, 'cancelled', BookingStatus.CANCELLED, user.sub, profile?.userId);
    return this.getBooking(id);
  }

  /**
   * FR-C13: reschedule a single not-yet-started visit. The original visit is
   * CANCELLED and a replacement visit with the new date/time is created and
   * linked via rescheduledFromId (history preserved).
   */
  async rescheduleCustomer(user: AuthUser, bookingId: string, dto: RescheduleVisitDto) {
    const booking = await this.prisma.booking.findFirst({
      where: { id: bookingId, customerId: user.sub },
      include: { caregiver: { select: { id: true, userId: true } } },
    });
    if (!booking) {
      throw new NotFoundException('Booking not found');
    }
    if (booking.status === BookingStatus.CANCELLED || booking.status === BookingStatus.DECLINED) {
      throw new BadRequestException('Cannot reschedule a closed booking');
    }
    if (dto.timeWindowStart >= dto.timeWindowEnd) {
      throw new BadRequestException('timeWindowStart must be before timeWindowEnd');
    }
    const visit = await this.prisma.visit.findFirst({
      where: { id: dto.visitId, bookingId },
    });
    if (!visit) {
      throw new NotFoundException('Visit not found');
    }
    const reschedulable = ['REQUESTED', 'CONFIRMED'] as const;
    if (!reschedulable.includes(visit.status as (typeof reschedulable)[number])) {
      throw new BadRequestException('Only requested or confirmed visits can be rescheduled');
    }
    const targetDate = toDateOnly(dto.newDate);
    if (scheduledVisitInstant(targetDate, dto.timeWindowEnd) <= new Date()) {
      throw new BadRequestException('Rescheduled date and time window has already passed');
    }
    if (booking.status === BookingStatus.CONFIRMED) {
      const noticeMinutes = await this.config.getNumber('booking.cancelNoticeMinutes').catch(() => 0);
      if (noticeMinutes > 0 && visit.scheduledDate && visit.timeWindowStart && visit.timeWindowEnd) {
        const nowMs = Date.now();
        const startMs = scheduledVisitInstant(new Date(visit.scheduledDate), visit.timeWindowStart).getTime();
        const endMs = scheduledVisitInstant(new Date(visit.scheduledDate), visit.timeWindowEnd).getTime();
        if (endMs > nowMs && startMs - noticeMinutes * 60_000 <= nowMs) {
          throw new BadRequestException(
            'Cannot reschedule a confirmed visit within the required notice window before it starts',
          );
        }
      }
    }
    const priorReschedules = await this.prisma.visit.count({
      where: { bookingId, rescheduledFromId: { not: null } },
    });
    if (priorReschedules >= MAX_RESCHEDULES_PER_BOOKING) {
      throw new BadRequestException(
        'Reschedule limit reached for this booking. Please keep this slot or cancel if you need a new plan.',
      );
    }
    // Don't let the replacement overlap another visit the caregiver OR customer has committed to.
    const clash = await this.prisma.visit.findMany({
      where: {
        status: { in: COMMITTED_VISIT_STATUSES },
        id: { not: visit.id },
        booking: { caregiverId: booking.caregiver.id },
        scheduledDate: targetDate,
        timeWindowStart: { lt: dto.timeWindowEnd },
        timeWindowEnd: { gt: dto.timeWindowStart },
      },
      take: 1,
      select: { id: true },
    });
    if (clash.length > 0) {
      throw new ConflictException('That time overlaps another visit the caregiver has confirmed');
    }
    const custClash = await this.prisma.visit.findMany({
      where: {
        status: { in: [VisitStatus.REQUESTED, ...COMMITTED_VISIT_STATUSES] },
        id: { not: visit.id },
        booking: { customerId: user.sub, status: { in: [BookingStatus.REQUESTED, BookingStatus.CONFIRMED] } },
        scheduledDate: targetDate,
        timeWindowStart: { lt: dto.timeWindowEnd },
        timeWindowEnd: { gt: dto.timeWindowStart },
      },
      take: 1,
      select: { id: true },
    });
    if (custClash.length > 0) {
      throw new ConflictException('That time overlaps another visit in your schedule');
    }

    const replacement = await this.prisma.$transaction(async (tx) => {
      if (typeof (tx as { $executeRaw?: unknown }).$executeRaw === 'function') {
        await (tx as { $executeRaw: (q: TemplateStringsArray, ...v: unknown[]) => Promise<unknown> })
          .$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`visit:${visit.id}`})), pg_advisory_xact_lock(hashtext(${`cg:${booking.caregiver.id}`}))`;
      }
      if (typeof (tx.visit as { updateMany?: unknown }).updateMany === 'function') {
        const res = await tx.visit.updateMany({
          where: { id: visit.id, status: { in: ['REQUESTED', 'CONFIRMED'] } },
          data: { status: 'CANCELLED' },
        });
        if (res?.count === 0) {
          throw new ConflictException('This visit can no longer be rescheduled');
        }
      } else {
        await tx.visit.update({
          where: { id: visit.id },
          data: { status: 'CANCELLED' },
        });
      }
      await tx.visitStatusHistory.create({
        data: {
          visitId: visit.id,
          fromStatus: visit.status,
          toStatus: 'CANCELLED',
          actorId: user.sub,
        },
      });
      const created = await tx.visit.create({
        data: {
          bookingId,
          scheduledDate: targetDate,
          timeWindowStart: dto.timeWindowStart,
          timeWindowEnd: dto.timeWindowEnd,
          status: booking.status === BookingStatus.CONFIRMED ? 'CONFIRMED' : 'REQUESTED',
          rescheduledFromId: visit.id,
        },
      });
      await tx.visitStatusHistory.create({
        data: { visitId: created.id, toStatus: created.status, actorId: user.sub },
      });
      if (typeof (tx as { payment?: { updateMany?: unknown } }).payment?.updateMany === 'function') {
        await (tx as { payment: { updateMany: PrismaService['payment']['updateMany'] } }).payment.updateMany({
          where: { visitId: visit.id },
          data: { visitId: created.id },
        });
      }
      if (booking.type === BookingType.SINGLE && typeof (tx as { booking?: { update?: unknown } }).booking?.update === 'function') {
        await tx.booking.update({
          where: { id: bookingId },
          data: {
            startDate: targetDate,
            endDate: targetDate,
            timeWindowStart: dto.timeWindowStart,
            timeWindowEnd: dto.timeWindowEnd,
          },
        });
      }
      return created;
    });

    await this.audit.log({
      actorId: user.sub,
      action: 'visit.rescheduled',
      entityType: 'Visit',
      entityId: visit.id,
      metadata: { bookingId, replacementVisitId: replacement.id, newDate: dto.newDate },
    });
    const newSlot = formatBookingSlot(dto.newDate, dto.timeWindowStart, dto.timeWindowEnd);
    await this.notifications.notify({
      userId: booking.caregiver.userId,
      event: 'visit.rescheduled',
      payload: {
        bookingId,
        originalVisitId: visit.id,
        visitId: replacement.id,
        scheduledDate: dto.newDate,
      },
      message: newSlot
        ? `Visit rescheduled by customer to ${newSlot}.`
        : 'A visit was rescheduled by the customer.',
    });
    this.realtime?.entityUpdated(
      { users: [user.sub, booking.caregiver.userId] },
      { type: 'visit', id: replacement.id, action: 'rescheduled', status: replacement.status, data: { bookingId, originalVisitId: visit.id } },
    );
    return replacement;
  }

  private async notifyCustomer(
    customerId: string,
    event: string,
    payload: Prisma.InputJsonObject,
    message?: string,
  ) {
    await this.notifications.notify({ userId: customerId, event, payload, message });
  }}

const SERVICE_LABELS: Record<string, string> = {
  DOCTOR: 'Doctor Consultation',
  NURSING: 'Nursing Care',
  PHYSIOTHERAPY: 'Physiotherapy',
  POST_SURGERY_CARE: 'Post-Surgery Care',
  ELDERLY_CARE: 'Elderly Care',
};

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatServiceLabel(service?: string | null): string {
  if (!service) return 'care visit';
  return SERVICE_LABELS[service] ?? service.replace(/_/g, ' ');
}

function formatTime12(hhmm?: string | null): string {
  if (!hhmm || !hhmm.includes(':')) return hhmm ?? '';
  const [hStr, mStr] = hhmm.split(':');
  const h = Number(hStr);
  const m = Number(mStr);
  if (Number.isNaN(h) || Number.isNaN(m)) return hhmm;
  const period = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m).padStart(2, '0')} ${period}`;
}

function formatBookingSlot(
  startDate?: Date | string | null,
  start?: string | null,
  end?: string | null,
): string {
  const parts: string[] = [];
  if (startDate) {
    const d = startDate instanceof Date ? startDate : new Date(startDate);
    if (!Number.isNaN(d.getTime())) {
      parts.push(`${d.getUTCDate()} ${SHORT_MONTHS[d.getUTCMonth()]}`);
    }
  }
  if (start && end) {
    parts.push(`${formatTime12(start)} – ${formatTime12(end)}`);
  } else if (start) {
    parts.push(formatTime12(start));
  }
  return parts.join(', ');
}

@ApiTags('Customer - Bookings')
@ApiBearerAuth()
@Roles(UserRole.CUSTOMER, UserRole.ADMIN)
@Controller('customer/bookings')
export class CustomerBookingsController {
  constructor(private readonly bookings: BookingsService) {}

  @Get()
  @ApiOperation({
    summary: 'List customer bookings',
    description: 'Bookings made by the customer, newest first, paginated. Filter with ?status=, ?group=active|waiting|past|all (the UI tabs, derived from visit completion) and free-text ?q= (patient / caregiver name / rate). Each item carries derivedStatus.',
  })
  list(@CurrentUser() user: AuthUser, @Query() query: ListBookingsQueryDto) {
    return this.bookings.listCustomer(user, query);
  }

  @Get('active-guard')
  @ApiOperation({
    summary: 'Check whether customer has a blocking live visit, unpaid bill, or open booking',
    description:
      'Returns active-booking concurrency state before creating a new booking so the client can show a live-visit block or confirm replacing an existing open booking.',
  })
  activeGuard(@CurrentUser() user: AuthUser) {
    return this.bookings.getCustomerBookingGuard(user);
  }

  @Get(':id')
  @ApiOperation({
    summary: 'Get booking details by ID',
    description: 'Returns full booking info including scheduled visits, patient profile, and address details.',
  })
  get(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.bookings.getCustomerBooking(user, id);
  }

  @Post()
  @ApiOperation({
    summary: 'Create single or recurring booking',
    description: 'Initiates a booking request for an approved caregiver. For recurring bookings, generates scheduled visits across selected weekdays.',
  })
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateBookingDto) {
    return this.bookings.createCustomerBooking(user, dto);
  }

  @Patch(':id/cancel')
  @ApiOperation({
    summary: 'Cancel booking',
    description: 'Cancels an active booking and its future visits within the permitted cancellation notice window.',
  })
  cancel(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelBookingDto,
  ) {
    return this.bookings.cancelCustomer(user, id, dto);
  }

  @Post(':id/prescriptions')
  @ApiConsumes('multipart/form-data')
  @ApiOperation({
    summary: 'Upload doctor prescription or care plan',
    description: 'Attaches a prescription image or PDF to the booking for the assigned caregiver.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file'],
      properties: {
        file: { type: 'string', format: 'binary', description: 'Prescription document (PDF, PNG, JPG, max 10MB)' },
      },
    },
  })
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 10 * 1024 * 1024 } }))
  uploadPrescription(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile() file: { originalname: string; mimetype: string; buffer: Buffer },
  ) {
    return this.bookings.uploadPrescription(user, id, file);
  }

  @Get(':id/prescriptions/:documentId')
  @ApiOperation({
    summary: 'Get presigned URL for prescription',
    description: 'Generates a secure temporary URL for the customer to view the prescription.',
  })
  prescriptionUrl(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('documentId', ParseUUIDPipe) documentId: string,
  ) {
    return this.bookings.prescriptionUrl(user, id, documentId);
  }

  @Patch(':id/reschedule')
  @ApiOperation({
    summary: 'Reschedule booking visit',
    description: 'Moves a visit to a new date and time window if permitted by notice rules.',
  })
  reschedule(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RescheduleVisitDto,
  ) {
    return this.bookings.rescheduleCustomer(user, id, dto);
  }
}

@ApiTags('Caregiver - Bookings')
@ApiBearerAuth()
@Roles(UserRole.CAREGIVER)
@Controller('caregiver/bookings')
export class CaregiverBookingsController {
  constructor(private readonly bookings: BookingsService) {}

  @Get()
  @ApiOperation({
    summary: 'List incoming booking requests',
    description: 'Booking requests assigned to the caregiver. Filter with ?status=, ?group= and ?q= (patient / customer name / rate). Each item carries derivedStatus and priorVisitsWithCaregiver (completed visits with this customer on other bookings).',
  })
  list(@CurrentUser() user: AuthUser, @Query() query: ListBookingsQueryDto) {
    return this.bookings.listCaregiver(user, query);
  }

  @Post(':id/accept')
  @ApiOperation({
    summary: 'Accept booking request',
    description: 'Caregiver accepts an incoming booking request within the response window.',
  })
  accept(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.bookings.accept(user, id);
  }

  @Post(':id/decline')
  @ApiOperation({
    summary: 'Decline booking request',
    description: 'Caregiver declines a booking request with a reason.',
  })
  decline(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RejectBookingDto,
  ) {
    return this.bookings.decline(user, id, dto);
  }

  @Patch(':id/cancel')
  @ApiOperation({
    summary: 'Cancel confirmed booking (records strike)',
    description:
      'Allows a caregiver to release a confirmed booking before travel starts in an emergency, freeing the customer immediately while recording a strike.',
  })
  cancel(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelBookingDto,
  ) {
    return this.bookings.cancelCaregiver(user, id, dto);
  }

  @Get(':id/prescriptions/:documentId')
  @ApiOperation({
    summary: 'Caregiver view booking prescription',
    description: 'Generates a secure presigned URL for the caregiver to inspect the patient prescription.',
  })
  prescriptionUrl(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('documentId', ParseUUIDPipe) documentId: string,
  ) {
    return this.bookings.prescriptionUrl(user, id, documentId);
  }
}

@Module({
  imports: [NotificationsModule, PromosModule, PlatformConfigModule, CaregiversModule],
  controllers: [CustomerBookingsController, CaregiverBookingsController],
  providers: [BookingsService],
  exports: [BookingsService],
})
export class BookingsModule {}
