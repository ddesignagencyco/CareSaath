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
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { BookingStatus, Prisma, UserRole, VisitStatus } from '../generated/prisma/client.js';
import { AuditService } from '../common/audit/audit.module.js';
import { decryptMaybe, deriveKey } from '../common/crypto/field-encryption.js';
import type { AuthUser } from '../common/decorators/current-user.decorator.js';
import { CurrentUser } from '../common/decorators/current-user.decorator.js';
import { Roles } from '../common/decorators/roles.decorator.js';
import { Paginated, paginate } from '../common/dto/pagination.js';
import { PrismaService } from '../common/prisma/prisma.service.js';
import { RealtimeService } from '../realtime/realtime.service.js';

const MEDICAL_KEY = deriveKey('MEDICAL_ENCRYPTION_KEY', process.env['MEDICAL_DATA_KEY'] ?? 'caresaath-dev-medical-key');

export class ForceCancelVisitDto {
  @ApiPropertyOptional({ example: 'Caregiver unresponsive after going en-route' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class ListAdminBookingsQueryDto {
  @ApiPropertyOptional({ enum: BookingStatus })
  @IsOptional()
  @IsEnum(BookingStatus)
  status?: BookingStatus;

  @ApiPropertyOptional({ description: 'true: only ASAP (isImmediate) bookings' })
  @IsOptional()
  @Transform(({ value }) => (value === 'true' ? true : value === 'false' ? false : value))
  @IsBoolean()
  isImmediate?: boolean;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  customerId?: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  caregiverId?: string;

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

export class ListAdminVisitsQueryDto {
  @ApiPropertyOptional({ enum: VisitStatus })
  @IsOptional()
  @IsEnum(VisitStatus)
  status?: VisitStatus;

  @ApiPropertyOptional({ format: 'uuid', description: 'Only visits for this booking' })
  @IsOptional()
  @IsUUID()
  bookingId?: string;

  @ApiPropertyOptional({ example: '2026-10-25', description: 'Only visits scheduled on or after this date' })
  @IsOptional()
  @IsDateString()
  from?: string;

  @ApiPropertyOptional({ example: '2026-10-31', description: 'Only visits scheduled on or before this date' })
  @IsOptional()
  @IsDateString()
  to?: string;

  @ApiPropertyOptional({ enum: ['asc', 'desc'], default: 'desc' })
  @IsOptional()
  @IsIn(['asc', 'desc'])
  sort: 'asc' | 'desc' = 'desc';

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

const ADMIN_BOOKING_INCLUDE = {
  customer: { select: { id: true, fullName: true, phone: true } },
  caregiver: { select: { id: true, specialty: true, user: { select: { fullName: true } } } },
  patient: { select: { id: true, name: true, relationship: true } },
  address: { select: { id: true, addressLine: true, city: true } },
  visits: { select: { id: true, status: true, scheduledDate: true } },
} satisfies Prisma.BookingInclude;

const ADMIN_BOOKING_DETAIL_INCLUDE = {
  customer: {
    select: {
      id: true,
      fullName: true,
      phone: true,
      email: true,
      photoKey: true,
      createdAt: true,
    },
  },
  caregiver: {
    select: {
      id: true,
      specialty: true,
      experienceYears: true,
      licenseBody: true,
      licenseNumber: true,
      ratePerVisit: true,
      user: {
        select: {
          id: true,
          fullName: true,
          phone: true,
          email: true,
          photoKey: true,
        },
      },
    },
  },
  patient: {
    select: {
      id: true,
      name: true,
      relationship: true,
      dateOfBirth: true,
      gender: true,
      medicalContext: true,
    },
  },
  address: {
    select: {
      id: true,
      label: true,
      addressLine: true,
      city: true,
      latitude: true,
      longitude: true,
    },
  },
  visits: {
    select: {
      id: true,
      status: true,
      scheduledDate: true,
      timeWindowStart: true,
      timeWindowEnd: true,
      enRouteAt: true,
      checkInAt: true,
      checkOutAt: true,
      checkInMethod: true,
      checkOutMethod: true,
      checkInLat: true,
      checkInLng: true,
      checkOutLat: true,
      checkOutLng: true,
      note: { select: { id: true, summary: true, submittedAt: true } },
    },
    orderBy: { scheduledDate: 'asc' as const },
  },
  prescriptions: {
    select: {
      id: true,
      fileKey: true,
      mimeType: true,
      sizeBytes: true,
      createdAt: true,
    },
  },
  promoCode: {
    select: {
      id: true,
      code: true,
      discountType: true,
      discountValue: true,
    },
  },
} satisfies Prisma.BookingInclude;

const ADMIN_VISIT_INCLUDE = {
  booking: {
    select: {
      id: true,
      status: true,
      isImmediate: true,
      cancelledAt: true,
      cancelledById: true,
      cancelReason: true,
      customer: { select: { id: true, fullName: true, phone: true } },
      caregiver: { select: { id: true, specialty: true, user: { select: { fullName: true } } } },
      address: { select: { id: true, addressLine: true, city: true } },
    },
  },
  statusHistory: { orderBy: { at: 'asc' as const } },
} satisfies Prisma.VisitInclude;

const ADMIN_VISIT_DETAIL_INCLUDE = {
  booking: {
    include: {
      customer: {
        select: {
          id: true,
          fullName: true,
          phone: true,
          email: true,
          photoKey: true,
        },
      },
      caregiver: {
        select: {
          id: true,
          specialty: true,
          experienceYears: true,
          licenseBody: true,
          licenseNumber: true,
          user: {
            select: {
              id: true,
              fullName: true,
              phone: true,
              email: true,
              photoKey: true,
            },
          },
        },
      },
      patient: {
        select: {
          id: true,
          name: true,
          relationship: true,
          dateOfBirth: true,
          gender: true,
          medicalContext: true,
        },
      },
      address: {
        select: {
          id: true,
          label: true,
          addressLine: true,
          city: true,
          latitude: true,
          longitude: true,
        },
      },
    },
  },
  statusHistory: { orderBy: { at: 'asc' as const } },
  note: { select: { id: true, summary: true, submittedAt: true } },
  payments: {
    select: {
      id: true,
      amount: true,
      status: true,
      method: true,
      createdAt: true,
      paidAt: true,
    },
  },
  safetyIncidents: {
    select: {
      id: true,
      description: true,
      priority: true,
      status: true,
      createdAt: true,
    },
  },
  disputes: {
    select: {
      id: true,
      description: true,
      priority: true,
      status: true,
      createdAt: true,
    },
  },
} satisfies Prisma.VisitInclude;

/**
 * Admin read-only bookings/visits browser (pre-prod QA gap: operators had no
 * admin/* endpoint to look up a booking/visit, ASAP bookings, GPS check-in/out,
 * or cancellations — they could only see what customers/caregivers see).
 */
@Injectable()
export class AdminBookingsService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly audit?: AuditService,
    @Optional() private readonly realtime?: RealtimeService,
  ) {}

  async listBookings(query: ListAdminBookingsQueryDto): Promise<Paginated<unknown>> {
    const where: Prisma.BookingWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.isImmediate !== undefined ? { isImmediate: query.isImmediate } : {}),
      ...(query.customerId ? { customerId: query.customerId } : {}),
      ...(query.caregiverId ? { caregiverId: query.caregiverId } : {}),
    };
    const [total, items] = await this.prisma.$transaction([
      this.prisma.booking.count({ where }),
      this.prisma.booking.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (query.page - 1) * query.limit,
        take: query.limit,
        include: ADMIN_BOOKING_INCLUDE,
      }),
    ]);
    return paginate(items, query.page, query.limit, total);
  }

  async getBooking(id: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { id },
      include: ADMIN_BOOKING_DETAIL_INCLUDE,
    });
    if (!booking) {
      throw new NotFoundException('Booking not found');
    }
    return {
      ...booking,
      patient: booking.patient
        ? {
            ...booking.patient,
            medicalContext: decryptMaybe(booking.patient.medicalContext, MEDICAL_KEY),
          }
        : booking.patient,
    };
  }

  async listVisits(query: ListAdminVisitsQueryDto): Promise<Paginated<unknown>> {
    const scheduledDate: Prisma.DateTimeFilter = {};
    if (query.from) scheduledDate.gte = new Date(query.from);
    if (query.to) scheduledDate.lte = new Date(query.to);
    const where: Prisma.VisitWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.bookingId ? { bookingId: query.bookingId } : {}),
      ...(Object.keys(scheduledDate).length > 0 ? { scheduledDate } : {}),
    };
    const [total, items] = await this.prisma.$transaction([
      this.prisma.visit.count({ where }),
      this.prisma.visit.findMany({
        where,
        orderBy: { scheduledDate: query.sort },
        skip: (query.page - 1) * query.limit,
        take: query.limit,
        include: ADMIN_VISIT_INCLUDE,
      }),
    ]);
    return paginate(items, query.page, query.limit, total);
  }

  async getVisit(id: string) {
    const visit = await this.prisma.visit.findUnique({
      where: { id },
      include: ADMIN_VISIT_DETAIL_INCLUDE,
    });
    if (!visit) {
      throw new NotFoundException('Visit not found');
    }
    return {
      ...visit,
      booking: visit.booking
        ? {
            ...visit.booking,
            patient: visit.booking.patient
              ? {
                  ...visit.booking.patient,
                  medicalContext: decryptMaybe(visit.booking.patient.medicalContext, MEDICAL_KEY),
                }
              : visit.booking.patient,
          }
        : visit.booking,
    };
  }

  /** Force-cancel a stuck live/open visit (EN_ROUTE..CHECKED_OUT/CONFIRMED) so both parties are unblocked. */
  async forceCancelVisit(admin: AuthUser, id: string, dto: ForceCancelVisitDto) {
    const visit = await this.prisma.visit.findUnique({
      where: { id },
      include: {
        booking: {
          select: {
            id: true,
            customerId: true,
            caregiverId: true,
            status: true,
            caregiver: { select: { userId: true } },
          },
        },
      },
    });
    if (!visit) {
      throw new NotFoundException('Visit not found');
    }
    if (visit.status === VisitStatus.COMPLETED || visit.status === VisitStatus.CANCELLED || visit.status === VisitStatus.DECLINED) {
      throw new BadRequestException(`Cannot force-cancel a visit in ${visit.status} state`);
    }
    const reason = dto.reason?.trim() || 'Force-cancelled by admin operator';
    await this.prisma.$transaction(async (tx) => {
      await tx.visit.update({ where: { id }, data: { status: VisitStatus.CANCELLED } });
      await tx.visitStatusHistory.create({
        data: { visitId: id, fromStatus: visit.status, toStatus: VisitStatus.CANCELLED, actorId: admin.sub },
      });
      const openCount = await tx.visit.count({
        where: {
          bookingId: visit.bookingId,
          status: { in: [VisitStatus.REQUESTED, VisitStatus.CONFIRMED, VisitStatus.EN_ROUTE, VisitStatus.CHECKED_IN, VisitStatus.IN_PROGRESS, VisitStatus.CHECKED_OUT] },
        },
      });
      if (openCount === 0) {
        const completedCount = await tx.visit.count({
          where: { bookingId: visit.bookingId, status: VisitStatus.COMPLETED },
        });
        await tx.booking.update({
          where: { id: visit.bookingId },
          data:
            completedCount > 0
              ? { status: BookingStatus.COMPLETED }
              : {
                  status: BookingStatus.CANCELLED,
                  cancelledAt: new Date(),
                  cancelledById: admin.sub,
                  cancelReason: reason,
                },
        });
      }
    });
    await this.audit?.log({
      actorId: admin.sub,
      action: 'visit.force_cancelled',
      entityType: 'Visit',
      entityId: id,
      metadata: { fromStatus: visit.status, bookingId: visit.bookingId, reason },
    });
    this.realtime?.entityUpdated(
      { users: [visit.booking.customerId, visit.booking.caregiver.userId], roles: [UserRole.ADMIN] },
      { type: 'visit', id, action: 'cancelled', status: VisitStatus.CANCELLED, data: { bookingId: visit.bookingId } },
    );
    return this.getVisit(id);
  }
}

@ApiTags('Admin - Bookings & Visits')
@ApiBearerAuth()
@Roles(UserRole.ADMIN)
@Controller('admin/bookings')
export class AdminBookingsController {
  constructor(private readonly service: AdminBookingsService) {}

  @Get()
  @ApiOperation({
    summary: 'Browse all bookings',
    description: 'Operator lookup of any booking, filterable by status, ASAP (isImmediate), customer, or caregiver.',
  })
  list(@Query() query: ListAdminBookingsQueryDto) {
    return this.service.listBookings(query);
  }

  @Get(':id')
  @ApiOperation({
    summary: 'View a booking',
    description: 'Full booking detail including customer, caregiver, address, and its visits, for operator lookup.',
  })
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.service.getBooking(id);
  }
}

@ApiTags('Admin - Bookings & Visits')
@ApiBearerAuth()
@Roles(UserRole.ADMIN)
@Controller('admin/visits')
export class AdminVisitsController {
  constructor(private readonly service: AdminBookingsService) {}

  @Get()
  @ApiOperation({
    summary: 'Browse all visits',
    description: 'Operator lookup of any visit (timeline, GPS check-in/out, cancellation), filterable by status, booking, or date range.',
  })
  list(@Query() query: ListAdminVisitsQueryDto) {
    return this.service.listVisits(query);
  }

  @Get(':id')
  @ApiOperation({
    summary: 'View a visit',
    description: 'Full visit detail: status timeline, GPS check-in/out, and the parent booking (including cancellation reason if cancelled).',
  })
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.service.getVisit(id);
  }

  @Post(':id/force-cancel')
  @ApiOperation({
    summary: 'Force-cancel a stuck visit',
    description: 'Releases both customer and caregiver locks on an abandoned or stuck visit.',
  })
  forceCancel(
    @CurrentUser() admin: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ForceCancelVisitDto,
  ) {
    return this.service.forceCancelVisit(admin, id, dto);
  }
}

@Module({
  controllers: [AdminBookingsController, AdminVisitsController],
  providers: [AdminBookingsService],
  exports: [AdminBookingsService],
})
export class AdminBookingsModule {}
