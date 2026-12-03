import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Injectable,
  Module,
  NotFoundException,
  Optional,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Res,
  SetMetadata,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { Transform, Type } from 'class-transformer';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiProperty,
  ApiPropertyOptional,
  ApiTags,
} from '@nestjs/swagger';
import {
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import {
  LicenseBody,
  Prisma,
  Specialty,
  StrikeReason,
  UserRole,
  VerificationStatus,
  VisitStatus,
} from '../generated/prisma/client.js';
import { AuditService } from '../common/audit/audit.module.js';
import {
  decryptMaybe,
  deriveKey,
  encryptField,
  maskValue,
} from '../common/crypto/field-encryption.js';
import type { AuthUser } from '../common/decorators/current-user.decorator.js';
import { CurrentUser } from '../common/decorators/current-user.decorator.js';
import { IS_PUBLIC_KEY, Public } from '../common/decorators/public.decorator.js';
import { PrismaService } from '../common/prisma/prisma.service.js';
import { RedisService } from '../common/redis/redis.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { AuthService } from '../auth/auth.service.js';
import { NotificationsModule, NotificationsService } from '../notifications/notifications.module.js';
import { RealtimeEvents, RealtimeService } from '../realtime/realtime.service.js';
import { StorageService, withFileUrl } from '../common/storage/storage.module.js';
import { Paginated, paginate } from '../common/dto/pagination.js';
import { PlatformConfigModule, ConfigService } from '../config/platform-config.module.js';
import { distanceMeters } from '../common/geo.js';
import { imminentConfirmedVisitWhere, todayInPakistan } from '../common/pakistan-time.js';
import { resolveCaregiverBadge } from './badge.js';

/** ERD §3.1 / TRD §9: caregiver CNIC is stored encrypted at rest. */
const CNIC_KEY = deriveKey('CNIC_ENCRYPTION_KEY', 'caresaath-dev-cnic-key');

/**
 * Result of a public search: the page itself plus where it came from. The
 * cache state is exposed as the `X-Cache` response header so the load tests
 * can measure the Redis hit ratio.
 */
export interface SearchResult {
  result: Paginated<unknown>;
  cache: 'HIT' | 'MISS';
}

export class RegisterCaregiverDto {
  @ApiProperty({
    example: '35201-1111111-1',
    description: '13-digit Pakistani CNIC with dashes (15 characters total)',
  })
  @IsString()
  @MinLength(15)
  @MaxLength(15)
  cnic!: string;

  @ApiProperty({
    example: 'PNC-100001',
    description: 'Official license or registration number (e.g. PNC or PMDC)',
  })
  @IsString()
  @MinLength(3)
  @MaxLength(40)
  licenseNumber!: string;

  @ApiProperty({
    enum: LicenseBody,
    example: LicenseBody.PNC,
    description: 'Licensing medical authority (PNC or PMDC)',
  })
  @IsEnum(LicenseBody)
  licenseBody!: LicenseBody;

  @ApiPropertyOptional({
    example: '2027-06-30',
    description: 'PMDC registration expiry date (when licenseBody is PMDC)',
  })
  @IsOptional()
  @IsDateString()
  pmdcExpiryDate?: string;

  @ApiPropertyOptional({
    example: '2027-06-30',
    description: 'PNC registration expiry date (when licenseBody is PNC)',
  })
  @IsOptional()
  @IsDateString()
  pncExpiryDate?: string;

  @ApiProperty({
    enum: Specialty,
    example: Specialty.NURSING,
    description: 'Primary clinical specialization',
  })
  @IsEnum(Specialty)
  specialty!: Specialty;

  @ApiPropertyOptional({ example: 8, description: 'Years of clinical experience' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(60)
  experienceYears?: number;

  @ApiPropertyOptional({
    example: 'Registered nurse with 8 years of hospital and intensive home-care experience.',
    description: 'Professional summary / bio',
  })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  bio?: string;

  @ApiProperty({
    example: ['Lahore'],
    description: 'List of cities where the caregiver provides home visits',
  })
  @IsArray()
  @IsString({ each: true })
  serviceCities!: string[];

  @ApiProperty({
    example: 60000,
    description: 'Rate per visit in paisa / minor units (e.g. 60000 paisa = PKR 600)',
  })
  @IsInt()
  @Min(1000)
  ratePerVisit!: number;

  @ApiPropertyOptional({
    example: 50000,
    description: 'Lower bound of the self-set pricing bracket (paisa). Defaults to ratePerVisit when omitted.',
  })
  @IsOptional()
  @IsInt()
  @Min(1000)
  minRatePerVisit?: number;

  @ApiPropertyOptional({
    example: 80000,
    description: 'Upper bound of the self-set pricing bracket (paisa). Defaults to ratePerVisit when omitted.',
  })
  @IsOptional()
  @IsInt()
  @Min(1000)
  maxRatePerVisit?: number;
}

export class UpdateCaregiverProfileDto {
  @ApiPropertyOptional({ enum: Specialty, example: Specialty.NURSING })
  @IsOptional()
  @IsEnum(Specialty)
  specialty?: Specialty;

  @ApiPropertyOptional({ example: 65000, description: 'New rate per visit in paisa; must stay within the current (or newly set) pricing bracket' })
  @IsOptional()
  @IsInt()
  @Min(1000)
  ratePerVisit?: number;

  @ApiPropertyOptional({ example: 50000, description: 'New lower bound of the pricing bracket (paisa)' })
  @IsOptional()
  @IsInt()
  @Min(1000)
  minRatePerVisit?: number;

  @ApiPropertyOptional({ example: 80000, description: 'New upper bound of the pricing bracket (paisa)' })
  @IsOptional()
  @IsInt()
  @Min(1000)
  maxRatePerVisit?: number;

  @ApiPropertyOptional({ example: ['Lahore', 'Kasur'] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  serviceCities?: string[];

  @ApiPropertyOptional({ example: 'Updated bio highlighting stroke rehabilitation expertise.' })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  bio?: string;

  @ApiPropertyOptional({ example: 9 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(60)
  experienceYears?: number;

  @ApiPropertyOptional({
    example: '2028-06-30',
    description: 'Renewed PMDC registration expiry date (self-reported; relevant only when licenseBody is PMDC)',
  })
  @IsOptional()
  @IsDateString()
  pmdcExpiryDate?: string;

  @ApiPropertyOptional({
    example: '2028-06-30',
    description: 'Renewed PNC registration expiry date (self-reported; relevant only when licenseBody is PNC)',
  })
  @IsOptional()
  @IsDateString()
  pncExpiryDate?: string;
}

export class UpdateLocationDto {
  @ApiProperty({ example: 31.5204, description: 'Current latitude' })
  @IsNumber()
  @Min(-90)
  @Max(90)
  lat!: number;

  @ApiProperty({ example: 74.3587, description: 'Current longitude' })
  @IsNumber()
  @Min(-180)
  @Max(180)
  lng!: number;
}

export class SetAvailableNowDto {
  @ApiProperty({
    example: true,
    description: 'true opts in to immediate (ASAP / emergency) requests right now; false opts out. Only counts while the live location is fresh.',
  })
  @IsBoolean()
  available!: boolean;
}

export class SearchQueryDto {
  @ApiPropertyOptional({ enum: Specialty, example: Specialty.NURSING, description: 'Filter by specialty' })
  @IsOptional()
  @IsEnum(Specialty)
  specialty?: Specialty;

  @ApiPropertyOptional({ example: 'Lahore', description: 'Filter by service city' })
  @IsOptional()
  @IsString()
  city?: string;

  @ApiPropertyOptional({
    example: 31.4697,
    description: 'Customer latitude (used with lng for nearby-now urgent search).',
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(-90)
  @Max(90)
  lat?: number;

  @ApiPropertyOptional({ example: 74.4142, description: 'Customer longitude (used with lat for nearby-now urgent search).' })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(-180)
  @Max(180)
  lng?: number;

  @ApiPropertyOptional({ example: '2026-11-27', description: 'Optional YYYY-MM-DD date to filter caregivers available on that day' })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  date?: string;

  @ApiPropertyOptional({ example: '15:20', description: 'Optional HH:mm start time (used with date & timeWindowEnd)' })
  @IsOptional()
  @Matches(/^\d{2}:\d{2}$/)
  timeWindowStart?: string;

  @ApiPropertyOptional({ example: '16:20', description: 'Optional HH:mm end time (used with date & timeWindowStart)' })
  @IsOptional()
  @Matches(/^\d{2}:\d{2}$/)
  timeWindowEnd?: string;

  @ApiPropertyOptional({
    example: true,
    description:
      'Nearby-now (emergency) search: only APPROVED caregivers who are available now with a fresh live location within booking.immediateMaxDistanceMeters of lat/lng (both required). Each result carries distanceMeters and etaMinutes, sorted nearest first. Never cached.',
  })
  @IsOptional()
  @Transform(({ value }) => (value === 'true' || value === true ? true : value === 'false' || value === false ? false : value))
  @IsBoolean()
  immediate?: boolean;

  @ApiPropertyOptional({
    example: 10000,
    description: 'Optional search radius in meters (500–100000) for expanding live radar; defaults to booking.immediateMaxDistanceMeters.',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(500)
  @Max(100_000)
  radiusMeters?: number;

  @ApiPropertyOptional({
    example: true,
    description: 'When true (default), immediate=true filters to urgent-opted-in free caregivers; when false, returns all verified online caregivers nearby.',
  })
  @IsOptional()
  @Transform(({ value }) => (value === 'true' || value === true ? true : value === 'false' || value === false ? false : value))
  @IsBoolean()
  urgentOnly?: boolean;

  @ApiPropertyOptional({ example: 1, default: 1, description: 'Page number' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page = 1;

  @ApiPropertyOptional({ example: 20, default: 20, description: 'Items per page' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit = 20;
}

/** A caregiver actively engaged with a patient or pending checkout completion right now (mirrors BookingsModule): can't take an ASAP request. */
const ON_VISIT_STATUSES: VisitStatus[] = [
  VisitStatus.EN_ROUTE,
  VisitStatus.CHECKED_IN,
  VisitStatus.IN_PROGRESS,
  VisitStatus.CHECKED_OUT,
];

/** A caregiver's rate must sit within the bracket they set for themselves. */
function assertRateWithinBracket(rate: number, min: number, max: number): void {
  if (min > max) {
    throw new BadRequestException('minRatePerVisit must not be greater than maxRatePerVisit');
  }
  if (rate < min || rate > max) {
    throw new BadRequestException(
      `ratePerVisit (${rate}) must be between the pricing bracket ${min}-${max}`,
    );
  }
}

@Injectable()
export class CaregiversService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly storage: StorageService,
    private readonly redis: RedisService,
    private readonly config: ConfigService,
    private readonly auth: AuthService,
    @Optional() private readonly notifications?: NotificationsService,
    @Optional() private readonly realtime?: RealtimeService,
  ) {}

  /** Tell every client (both apps + web) that a caregiver's public data changed. */
  private caregiverChanged(userId: string, action: string): void {
    this.realtime?.entityUpdated(
      { users: [userId], roles: [UserRole.CUSTOMER, UserRole.CAREGIVER, UserRole.ADMIN] },
      { type: 'caregiver', id: userId, action },
    );
  }

  /** Public search results are cached in Redis; any coverage/visibility change must drop them. */
  private async invalidateSearchCache(): Promise<void> {
    try {
      await this.redis.deleteByPattern('search:caregivers:*');
    } catch {
      // The cache is short-lived; never fail the caregiver action over it.
    }
  }

  async register(user: AuthUser, dto: RegisterCaregiverDto) {
    const existing = await this.prisma.caregiverProfile.findUnique({
      where: { userId: user.sub },
    });
    if (user.role === UserRole.ADMIN) {
      throw new ForbiddenException('Admin accounts cannot register as caregivers');
    }
    if (existing) {
      throw new ConflictException('Caregiver profile already exists');
    }
    const commission = await this.prisma.commissionRate.findUnique({
      where: { category: dto.specialty },
    });
    if (!commission) {
      throw new NotFoundException(
        'Commission rate not configured for this specialty (run seed)',
      );
    }
    const minRatePerVisit = dto.minRatePerVisit ?? dto.ratePerVisit;
    const maxRatePerVisit = dto.maxRatePerVisit ?? dto.ratePerVisit;
    assertRateWithinBracket(dto.ratePerVisit, minRatePerVisit, maxRatePerVisit);

    const profile = await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: user.sub },
        data: { role: 'CAREGIVER' },
      });
      return tx.caregiverProfile.create({
        data: {
          userId: user.sub,
          cnic: encryptField(dto.cnic, CNIC_KEY),
          licenseNumber: dto.licenseNumber,
          licenseBody: dto.licenseBody,
          pmdcExpiryDate: dto.pmdcExpiryDate ? new Date(dto.pmdcExpiryDate) : null,
          pncExpiryDate: dto.pncExpiryDate ? new Date(dto.pncExpiryDate) : null,
          specialty: dto.specialty,
          experienceYears: dto.experienceYears ?? null,
          bio: dto.bio ?? null,
          serviceArea: { cities: dto.serviceCities },
          ratePerVisit: dto.ratePerVisit,
          minRatePerVisit,
          maxRatePerVisit,
          commissionRateId: commission.id,
        },
      });
    });
    await this.audit.log({
      actorId: user.sub,
      action: 'caregiver.registered',
      entityType: 'CaregiverProfile',
      entityId: profile.id,
      metadata: { status: VerificationStatus.PENDING },
    });
    // The account's role just changed; hand back tokens that carry CAREGIVER so no refresh round-trip is needed.
    await this.notifications?.notifyAdmins({
      event: 'caregiver.registered',
      payload: { caregiverId: profile.id, specialty: dto.specialty },
      message: 'A new caregiver registered and is waiting for verification.',
    });
    this.realtime?.entityUpdated(
      { users: [user.sub], roles: ['ADMIN'] },
      { type: 'caregiver', id: profile.id, action: 'registered', status: VerificationStatus.PENDING },
    );
    const tokens = await this.auth.issueTokens(user.sub, 'CAREGIVER', user.phone);
    return { ...profile, cnic: maskValue(dto.cnic, 4), ...tokens };
  }

  /** Public delivery URL for a stored photo key, or null when none was uploaded. */
  private async photoUrlFor(photoKey: string | null): Promise<string | null> {
    return photoKey ? this.storage.presignedGet(photoKey) : null;
  }

  /** Batched completed-visit counts per caregiverId (avoids N+1 visit.count queries). */
  private async completedVisitsCountMap(caregiverIds: string[]): Promise<Map<string, number>> {
    const map = new Map<string, number>();
    if (caregiverIds.length === 0) return map;
    if (typeof (this.prisma.visit as { findMany?: unknown } | undefined)?.findMany !== 'function') {
      await Promise.all(
        caregiverIds.map(async (id) => {
          map.set(id, await this.completedVisitsCount(id));
        }),
      );
      return map;
    }
    const rows =
      (await this.prisma.visit.findMany({
        where: { status: 'COMPLETED', booking: { caregiverId: { in: caregiverIds } } },
        select: { booking: { select: { caregiverId: true } } },
      })) ?? [];
    for (const r of rows) {
      const cid = (r as { booking?: { caregiverId?: string } }).booking?.caregiverId;
      if (cid) map.set(cid, (map.get(cid) ?? 0) + 1);
    }
    return map;
  }

  /** How many visits this caregiver has fully completed, for ranking/badges. */
  private async completedVisitsCount(caregiverId: string): Promise<number> {
    return this.prisma.visit.count({
      where: { status: 'COMPLETED', booking: { caregiverId } },
    });
  }

  async getMine(user: AuthUser) {
    const profile = await this.prisma.caregiverProfile.findUnique({
      where: { userId: user.sub },
      include: {
        documents: true,
        credentialReviews: { orderBy: { decidedAt: 'desc' }, take: 5 },
        commissionRate: true,
      },
    });
    if (!profile) {
      throw new NotFoundException('Caregiver profile not found');
    }
    const cnic = decryptMaybe(profile.cnic, CNIC_KEY);
    const completedVisits = await this.completedVisitsCount(profile.id);
    const maxAgeMinutes = await this.config.getNumber('caregiver.availableNowMaxFixAgeMinutes').catch(() => 10);
    const locationActive = Boolean(
      profile.locationUpdatedAt && Date.now() - profile.locationUpdatedAt.getTime() <= maxAgeMinutes * 60_000,
    );
    return {
      ...profile,
      documents: await Promise.all(profile.documents.map((doc) => withFileUrl(this.storage, doc))),
      cnic: cnic ? maskValue(cnic, 4) : null,
      photoUrl: await this.photoUrlFor(profile.photoKey),
      locationActive,
      availableNow: await this.isAvailableNow(profile),
      badge: resolveCaregiverBadge(profile.badgeOverride, {
        experienceYears: profile.experienceYears,
        ratingAverage: profile.ratingAverage,
        ratingCount: profile.ratingCount,
        completedVisits,
      }),
    };
  }

  async updateProfile(user: AuthUser, dto: UpdateCaregiverProfileDto) {
    const profile = await this.prisma.caregiverProfile.findUnique({
      where: { userId: user.sub },
    });
    if (!profile) {
      throw new NotFoundException('Caregiver profile not found');
    }
    let commissionRateId = profile.commissionRateId;
    if (dto.specialty && dto.specialty !== profile.specialty) {
      const commission = await this.prisma.commissionRate.findUnique({
        where: { category: dto.specialty },
      });
      if (!commission) {
        throw new NotFoundException('Commission rate not configured for this specialty');
      }
      commissionRateId = commission.id;
    }
    const ratePerVisit = dto.ratePerVisit ?? profile.ratePerVisit;
    const minRatePerVisit = dto.minRatePerVisit ?? profile.minRatePerVisit ?? ratePerVisit;
    const maxRatePerVisit = dto.maxRatePerVisit ?? profile.maxRatePerVisit ?? ratePerVisit;
    if (
      dto.ratePerVisit !== undefined ||
      dto.minRatePerVisit !== undefined ||
      dto.maxRatePerVisit !== undefined
    ) {
      assertRateWithinBracket(ratePerVisit, minRatePerVisit, maxRatePerVisit);
    }
    const updated = await this.prisma.caregiverProfile.update({
      where: { id: profile.id },
      data: {
        ...(dto.specialty !== undefined ? { specialty: dto.specialty } : {}),
        ...(dto.ratePerVisit !== undefined ? { ratePerVisit: dto.ratePerVisit } : {}),
        ...(dto.minRatePerVisit !== undefined ? { minRatePerVisit: dto.minRatePerVisit } : {}),
        ...(dto.maxRatePerVisit !== undefined ? { maxRatePerVisit: dto.maxRatePerVisit } : {}),
        ...(dto.serviceCities !== undefined
          ? { serviceArea: { cities: dto.serviceCities } }
          : {}),
        ...(dto.bio !== undefined ? { bio: dto.bio } : {}),
        ...(dto.experienceYears !== undefined
          ? { experienceYears: dto.experienceYears }
          : {}),
        ...(dto.pmdcExpiryDate !== undefined ? { pmdcExpiryDate: new Date(dto.pmdcExpiryDate) } : {}),
        ...(dto.pncExpiryDate !== undefined ? { pncExpiryDate: new Date(dto.pncExpiryDate) } : {}),
        commissionRateId,
      },
    });
    await this.audit.log({
      actorId: user.sub,
      action: 'caregiver.profile.updated',
      entityType: 'CaregiverProfile',
      entityId: profile.id,
    });
    // Specialty/cities/rate/bio drive the public directory and booking cards on
    // both clients — drop the Redis search cache and push a live refresh.
    await this.invalidateSearchCache();
    this.caregiverChanged(user.sub, 'profile_updated');
    return updated;
  }

  async uploadDocument(
    user: AuthUser,
    type: string,
    file: { originalname: string; mimetype: string; buffer: Buffer },
  ) {
    const profile = await this.prisma.caregiverProfile.findUnique({
      where: { userId: user.sub },
    });
    if (!profile) {
      throw new NotFoundException('Caregiver profile not found');
    }
    if (!file?.buffer) {
      throw new BadRequestException('Document file is required');
    }
    this.storage.validateUpload(file.mimetype, file.buffer.length);
    const stored = await this.storage.put(
      `caregivers/${profile.id}/docs`,
      file.originalname,
      file.buffer,
      file.mimetype,
    );
    const doc = await this.prisma.caregiverDocument.create({
      data: {
        caregiverId: profile.id,
        type: type as 'LICENSE' | 'CERTIFICATE' | 'CNIC_COPY' | 'OTHER',
        fileKey: stored.fileKey,
        mimeType: stored.mimeType,
        sizeBytes: stored.sizeBytes,
      },
    });
    await this.audit.log({
      actorId: user.sub,
      action: 'caregiver.document.uploaded',
      entityType: 'CaregiverDocument',
      entityId: doc.id,
      metadata: { type: doc.type },
    });
    await this.notifications?.notifyAdmins({
      event: 'caregiver.document.uploaded',
      payload: { caregiverId: profile.id, documentId: doc.id, type: doc.type },
      message: 'A caregiver uploaded a credential document for review.',
    });
    this.realtime?.entityUpdated(
      { users: [user.sub], roles: ['ADMIN'] },
      { type: 'caregiver', id: profile.id, action: 'document_uploaded', data: { documentId: doc.id, type: doc.type } },
    );
    return withFileUrl(this.storage, doc);
  }

  async documentUrl(user: AuthUser, documentId: string) {
    const profile = await this.prisma.caregiverProfile.findUnique({
      where: { userId: user.sub },
    });
    if (!profile) {
      throw new NotFoundException('Caregiver profile not found');
    }
    const doc = await this.prisma.caregiverDocument.findFirst({
      where: { id: documentId, caregiverId: profile.id },
    });
    if (!doc) {
      throw new NotFoundException('Document not found');
    }
    return { url: await this.storage.presignedGet(doc.fileKey) };
  }

  /** Lets a caregiver remove a wrongly-uploaded document and re-upload, before verification locks it in. */
  async deleteDocument(user: AuthUser, documentId: string) {
    const profile = await this.prisma.caregiverProfile.findUnique({
      where: { userId: user.sub },
    });
    if (!profile) {
      throw new NotFoundException('Caregiver profile not found');
    }
    const doc = await this.prisma.caregiverDocument.findFirst({
      where: { id: documentId, caregiverId: profile.id },
    });
    if (!doc) {
      throw new NotFoundException('Document not found');
    }
    if (profile.verificationStatus === VerificationStatus.APPROVED) {
      throw new BadRequestException('Cannot remove a document once your profile is verified');
    }
    await this.prisma.caregiverDocument.delete({ where: { id: documentId } });
    await this.audit.log({
      actorId: user.sub,
      action: 'caregiver.document.deleted',
      entityType: 'CaregiverDocument',
      entityId: documentId,
      metadata: { type: doc.type },
    });
    return { ok: true as const };
  }

  /** Public search (FR-C3, FR-C4): only APPROVED caregivers of ACTIVE users. */
  async search(query: SearchQueryDto): Promise<SearchResult> {
    const hasWindow = Boolean(query.date && query.timeWindowStart && query.timeWindowEnd);
    const cacheKey = `search:caregivers:${query.specialty ?? 'all'}:${query.city ?? 'all'}:${hasWindow ? `${query.date}_${query.timeWindowStart}-${query.timeWindowEnd}` : 'anytime'}:${query.page}:${query.limit}`;
    const ttlSeconds = await this.config.getNumber('search.cacheTtlSeconds');
    if (ttlSeconds > 0) {
      const cached = await this.redis.client.get(cacheKey);
      if (cached) {
        return { result: JSON.parse(cached) as Paginated<unknown>, cache: 'HIT' };
      }
    }

    let slotFilter: Prisma.CaregiverProfileWhereInput = {};
    if (hasWindow) {
      const parsedDate = new Date(`${query.date!}T00:00:00.000Z`);
      if (!Number.isNaN(parsedDate.getTime())) {
        slotFilter = {
          bookings: {
            none: {
              visits: {
                some: {
                  scheduledDate: parsedDate,
                  status: { in: ['CONFIRMED', 'EN_ROUTE', 'CHECKED_IN', 'IN_PROGRESS', 'CHECKED_OUT'] },
                  timeWindowStart: { lt: query.timeWindowEnd! },
                  timeWindowEnd: { gt: query.timeWindowStart! },
                },
              },
            },
          },
        };
      }
    }

    const where: Prisma.CaregiverProfileWhereInput = {
      verificationStatus: VerificationStatus.APPROVED,
      user: { status: 'ACTIVE' },
      ...(query.specialty ? { specialty: query.specialty } : {}),
      ...(query.city
        ? { serviceArea: { path: ['cities'], array_contains: [query.city] } }
        : {}),
      ...slotFilter,
    };
    const baseSelect = {
      id: true,
      specialty: true,
      ratePerVisit: true,
      minRatePerVisit: true,
      maxRatePerVisit: true,
      experienceYears: true,
      bio: true,
      ratingAverage: true,
      ratingCount: true,
      serviceArea: true,
      photoKey: true,
      badgeOverride: true,
      user: { select: { fullName: true } },
    } satisfies Prisma.CaregiverProfileSelect;

    const [total, items] = await this.prisma.$transaction([
      this.prisma.caregiverProfile.count({ where }),
      this.prisma.caregiverProfile.findMany({
        where,
        orderBy: { ratingAverage: 'desc' },
        skip: (query.page - 1) * query.limit,
        take: query.limit,
        select: baseSelect,
      }),
    ]);

    const itemIds = items.map((i) => i.id);
    const activeRows =
      itemIds.length > 0 && typeof (this.prisma.visit as { findMany?: unknown } | undefined)?.findMany === 'function'
        ? await this.prisma.visit.findMany({
            where: { status: { in: ON_VISIT_STATUSES }, booking: { caregiverId: { in: itemIds } } },
            select: { booking: { select: { caregiverId: true } } },
          })
        : undefined;
    const onActiveVisitIds = new Set(
      (activeRows ?? [])
        .map((v) => (v as { booking?: { caregiverId?: string } }).booking?.caregiverId)
        .filter((cid): cid is string => Boolean(cid)),
    );

    const completedMap = await this.completedVisitsCountMap(itemIds);
    const withPhotos = await Promise.all(
      items.map(async ({ photoKey, ...rest }) => {
        const completedVisits = completedMap.get(rest.id) ?? 0;
        return {
          ...rest,
          onActiveVisit: onActiveVisitIds.has(rest.id),
          photoUrl: await this.photoUrlFor(photoKey),
          badge: resolveCaregiverBadge(rest.badgeOverride, {
            experienceYears: rest.experienceYears,
            ratingAverage: rest.ratingAverage,
            ratingCount: rest.ratingCount,
            completedVisits,
          }),
        };
      }),
    );
    const result = paginate(withPhotos, query.page, query.limit, total);
    if (ttlSeconds > 0) {
      await this.redis.client.set(cacheKey, JSON.stringify(result), 'EX', ttlSeconds);
    }
    return { result, cache: 'MISS' };
  }

  /** Public caregiver profile (FR-C4). */
  async getPublic(id: string) {
    const profile = await this.prisma.caregiverProfile.findFirst({
      where: {
        id,
        verificationStatus: VerificationStatus.APPROVED,
        user: { status: 'ACTIVE' },
      },
      select: {
        id: true,
        specialty: true,
        // Customers never see the raw license number (privacy); the council
        // (licenseBody) plus the APPROVED-only filter above is enough to show
        // "License verified by CareSaath". The number stays on admin/verification endpoints.
        licenseBody: true,
        experienceYears: true,
        bio: true,
        photoKey: true,
        ratePerVisit: true,
        minRatePerVisit: true,
        maxRatePerVisit: true,
        serviceArea: true,
        ratingAverage: true,
        ratingCount: true,
        badgeOverride: true,
        acceptingImmediate: true,
        locationUpdatedAt: true,
        verificationStatus: true,
        createdAt: true,
        user: { select: { fullName: true } },
      },
    });
    if (!profile) {
      throw new NotFoundException('Caregiver not found');
    }
    const {
      photoKey,
      acceptingImmediate,
      locationUpdatedAt,
      verificationStatus,
      ...rest
    } = profile;
    const today = todayInPakistan();
    const [completedVisits, availableNow, openVisits] = await Promise.all([
      this.completedVisitsCount(profile.id),
      this.isAvailableNow({
        id: profile.id,
        acceptingImmediate: Boolean(acceptingImmediate),
        locationUpdatedAt: locationUpdatedAt ?? null,
        verificationStatus: verificationStatus ?? VerificationStatus.APPROVED,
      }),
      typeof (this.prisma.visit as { findMany?: unknown } | undefined)?.findMany === 'function'
        ? this.prisma.visit.findMany({
            where: {
              booking: { caregiverId: profile.id },
              status: { in: [VisitStatus.CONFIRMED, ...ON_VISIT_STATUSES] },
              scheduledDate: { gte: today },
            },
            orderBy: [{ scheduledDate: 'asc' }, { timeWindowStart: 'asc' }],
            select: { status: true, scheduledDate: true, timeWindowStart: true, timeWindowEnd: true },
          })
        : Promise.resolve([]),
    ]);
    const committedRows = Array.isArray(openVisits) ? openVisits : [];
    const onActiveVisit = committedRows.some((v) => ON_VISIT_STATUSES.includes(v.status));
    const busySlots = committedRows.map((v) => ({
      date: v.scheduledDate instanceof Date ? v.scheduledDate.toISOString().slice(0, 10) : String(v.scheduledDate).slice(0, 10),
      timeWindowStart: v.timeWindowStart,
      timeWindowEnd: v.timeWindowEnd,
    }));
    return {
      ...rest,
      availableNow,
      onActiveVisit,
      busySlots,
      photoUrl: await this.photoUrlFor(photoKey),
      badge: resolveCaregiverBadge(profile.badgeOverride, {
        experienceYears: profile.experienceYears,
        ratingAverage: profile.ratingAverage,
        ratingCount: profile.ratingCount,
        completedVisits,
      }),
    };
  }

  async photoUrl(user: AuthUser) {
    const profile = await this.prisma.caregiverProfile.findUnique({
      where: { userId: user.sub },
    });
    if (!profile?.photoKey) {
      throw new NotFoundException('No photo uploaded');
    }
    return { url: await this.storage.presignedGet(profile.photoKey) };
  }

  async uploadPhoto(
    user: AuthUser,
    file?: { originalname: string; mimetype: string; buffer: Buffer },
  ) {
    if (!file?.buffer) {
      throw new BadRequestException('No photo uploaded');
    }
    const profile = await this.prisma.caregiverProfile.findUnique({
      where: { userId: user.sub },
    });
    if (!profile) {
      throw new NotFoundException('Caregiver profile not found');
    }
    this.storage.validateImageUpload(file.mimetype, file.buffer.length);
    const stored = await this.storage.put(
      `caregivers/${profile.id}/photo`,
      file.originalname,
      file.buffer,
      file.mimetype,
    );
    await this.prisma.$transaction([
      this.prisma.caregiverProfile.update({
        where: { id: profile.id },
        data: { photoKey: stored.fileKey },
      }),
      // Mirror the portrait on the user row so generic avatar URLs show it for every role.
      this.prisma.user.update({
        where: { id: user.sub },
        data: { photoKey: stored.fileKey },
      }),
    ]);
    return { photoKey: stored.fileKey };
  }

  /** Live GPS fix, used to judge proximity for immediate bookings. */
  async updateLocation(user: AuthUser, dto: UpdateLocationDto) {
    const profile = await this.prisma.caregiverProfile.findUnique({
      where: { userId: user.sub },
      select: { id: true, acceptingImmediate: true },
    });
    if (!profile) {
      throw new NotFoundException('Caregiver profile not found');
    }
    await this.prisma.caregiverProfile.update({
      where: { id: profile.id },
      data: { currentLat: dto.lat, currentLng: dto.lng, locationUpdatedAt: new Date() },
    });
    // Never broadcast raw caregiver coordinates globally to all customer sockets.
    this.realtime?.emit({ roles: [UserRole.CUSTOMER] }, RealtimeEvents.caregiverPresence, {
      caregiverId: profile.id,
      online: true,
      availableNow: profile.acceptingImmediate,
    });
    return { ok: true as const };
  }

  private async withdrawPendingOffersForCaregiver(caregiverId: string): Promise<void> {
    if (typeof this.prisma.careOffer?.findMany !== 'function') return;
    // Turning off urgent/emergency availability only withdraws urgent requests; scheduled & regular offers stay active.
    const pending = await this.prisma.careOffer.findMany({
      where: { caregiverId, status: 'PENDING', request: { isUrgent: true } },
      select: { id: true, requestId: true, request: { select: { customerId: true } } },
    });
    if (!pending || pending.length === 0) return;
    await this.prisma.careOffer.updateMany({
      where: { id: { in: pending.map((p) => p.id) }, status: 'PENDING' },
      data: { status: 'WITHDRAWN' },
    });
    for (const offer of pending) {
      this.realtime?.emit({ users: [offer.request.customerId] }, RealtimeEvents.careOfferUpsert, {
        requestId: offer.requestId,
        caregiverId,
        withdrawn: true,
      });
    }
  }

  /** Hard off: clears the last-known GPS fix so location sharing is fully stopped server-side, not just paused on the client. */
  async stopSharingLocation(user: AuthUser) {
    const profile = await this.prisma.caregiverProfile.findUnique({
      where: { userId: user.sub },
      select: { id: true },
    });
    if (!profile) {
      throw new NotFoundException('Caregiver profile not found');
    }
    const activeVisit = await this.prisma.visit.count({
      where: { status: { in: ON_VISIT_STATUSES }, booking: { caregiverId: profile.id } },
    });
    if (activeVisit > 0) {
      throw new BadRequestException('Complete your active visit and checkout before going offline');
    }
    await this.prisma.caregiverProfile.update({
      where: { id: profile.id },
      data: { currentLat: null, currentLng: null, locationUpdatedAt: null },
    });
    await this.withdrawPendingOffersForCaregiver(profile.id);
    this.realtime?.emit({ roles: [UserRole.CUSTOMER] }, RealtimeEvents.caregiverPresence, {
      caregiverId: profile.id,
      availableNow: false,
    });
    return { ok: true as const };
  }

  /**
   * "Available now" = opted in (acceptingImmediate) AND a live fix no older
   * than caregiver.availableNowMaxFixAgeMinutes AND not mid-visit. The location
   * heartbeat (PATCH /caregiver/location) is what keeps it alive; when the app
   * stops sending fixes it lapses on its own.
   */
  async isAvailableNow(
    profile: { id: string; acceptingImmediate: boolean; locationUpdatedAt: Date | null; verificationStatus: VerificationStatus },
    now = new Date(),
  ): Promise<boolean> {
    if (!profile.acceptingImmediate || profile.verificationStatus !== VerificationStatus.APPROVED) {
      return false;
    }
    const maxAgeMinutes = await this.config.getNumber('caregiver.availableNowMaxFixAgeMinutes');
    if (!profile.locationUpdatedAt || now.getTime() - profile.locationUpdatedAt.getTime() > maxAgeMinutes * 60_000) {
      return false;
    }
    const lockBeforeConfirmedMinutes = await this.config.getNumber(
      'booking.immediateLockBeforeConfirmedMinutes',
    );
    const imminentWhere = imminentConfirmedVisitWhere(now, lockBeforeConfirmedMinutes);
    const onVisit = await this.prisma.visit.count({
      where: {
        booking: { caregiverId: profile.id },
        ...(imminentWhere
          ? { OR: [{ status: { in: ON_VISIT_STATUSES } }, imminentWhere] }
          : { status: { in: ON_VISIT_STATUSES } }),
      },
    });
    return onVisit === 0;
  }

  /** The caregiver's "available now" toggle for immediate / emergency requests. */
  async setAvailableNow(user: AuthUser, dto: SetAvailableNowDto) {
    const profile = await this.prisma.caregiverProfile.findUnique({
      where: { userId: user.sub },
      select: { id: true, verificationStatus: true },
    });
    if (!profile) {
      throw new NotFoundException('Caregiver profile not found');
    }
    if (dto.available && profile.verificationStatus !== VerificationStatus.APPROVED) {
      throw new BadRequestException('Only verified (APPROVED) caregivers can take immediate requests');
    }
    const updated = await this.prisma.caregiverProfile.update({
      where: { id: profile.id },
      data: { acceptingImmediate: dto.available },
      select: { id: true, acceptingImmediate: true, locationUpdatedAt: true, verificationStatus: true },
    });
    if (!dto.available) {
      await this.withdrawPendingOffersForCaregiver(profile.id);
    }
    await this.audit.log({
      actorId: user.sub,
      action: dto.available ? 'caregiver.available_now.on' : 'caregiver.available_now.off',
      entityType: 'CaregiverProfile',
      entityId: profile.id,
    });
    this.caregiverChanged(user.sub, 'availability_changed');
    const availableNow = await this.isAvailableNow(updated);
    this.realtime?.emit({ roles: [UserRole.CUSTOMER] }, RealtimeEvents.caregiverPresence, {
      caregiverId: profile.id,
      acceptingImmediate: updated.acceptingImmediate,
      availableNow,
    });
    return {
      acceptingImmediate: updated.acceptingImmediate,
      availableNow,
      locationUpdatedAt: updated.locationUpdatedAt,
    };
  }

  /**
   * Nearby-now (emergency) discovery: APPROVED caregivers of ACTIVE users who
   * are available now (see isAvailableNow) with a live fix within
   * booking.immediateMaxDistanceMeters of the customer's point, nearest first,
   * each with distanceMeters and a rough etaMinutes. Live data, never cached.
   * Same distance rule as the immediate-booking check, so a listed caregiver
   * can actually be booked ASAP.
   */
  async searchNearbyNow(query: SearchQueryDto): Promise<Paginated<unknown>> {
    if (query.lat === undefined || query.lng === undefined) {
      throw new BadRequestException('immediate=true requires lat and lng');
    }
    const lat = query.lat;
    const lng = query.lng;
    const now = new Date();
    const [defaultMaxDistanceMeters, maxAgeMinutes, speedKmh, lockBeforeConfirmedMinutes] = await Promise.all([
      this.config.getNumber('booking.immediateMaxDistanceMeters'),
      this.config.getNumber('caregiver.availableNowMaxFixAgeMinutes'),
      this.config.getNumber('booking.immediateAvgSpeedKmh'),
      this.config.getNumber('booking.immediateLockBeforeConfirmedMinutes'),
    ]);
    const maxDistanceMeters = Math.min(query.radiusMeters ?? defaultMaxDistanceMeters, 50_000);
    const urgentOnly = query.urgentOnly !== false;
    const imminentWhere = urgentOnly ? imminentConfirmedVisitWhere(now, lockBeforeConfirmedMinutes) : null;
    // Cheap bounding box first so the DB narrows the candidates; the exact
    // great-circle distance is applied in memory below.
    const latDelta = maxDistanceMeters / 111_320;
    const lngDelta = maxDistanceMeters / (111_320 * Math.max(Math.cos((lat * Math.PI) / 180), 0.01));
    const candidates = await this.prisma.caregiverProfile.findMany({
      where: {
        verificationStatus: VerificationStatus.APPROVED,
        user: { status: 'ACTIVE' },
        ...(urgentOnly ? { acceptingImmediate: true } : {}),
        locationUpdatedAt: { gte: new Date(now.getTime() - maxAgeMinutes * 60_000) },
        currentLat: { gte: lat - latDelta, lte: lat + latDelta },
        currentLng: { gte: lng - lngDelta, lte: lng + lngDelta },
        ...(query.specialty ? { specialty: query.specialty } : {}),
        ...(query.city ? { serviceArea: { path: ['cities'], array_contains: [query.city] } } : {}),
        ...(urgentOnly
          ? {
              bookings: {
                none: {
                  visits: {
                    some: imminentWhere
                      ? { OR: [{ status: { in: ON_VISIT_STATUSES } }, imminentWhere] }
                      : { status: { in: ON_VISIT_STATUSES } },
                  },
                },
              },
            }
          : {}),
      },
      select: {
        id: true,
        specialty: true,
        ratePerVisit: true,
        minRatePerVisit: true,
        maxRatePerVisit: true,
        acceptingImmediate: true,
        experienceYears: true,
        bio: true,
        ratingAverage: true,
        ratingCount: true,
        serviceArea: true,
        photoKey: true,
        badgeOverride: true,
        currentLat: true,
        currentLng: true,
        locationUpdatedAt: true,
        user: { select: { fullName: true } },
      },
    });
    const metersPerMinute = (Math.max(speedKmh, 1) * 1000) / 60;
    const nearby = candidates
      .map(({ currentLat, currentLng, ...rest }) => {
        const latNum = Number(currentLat);
        const lngNum = Number(currentLng);
        const meters = Math.round(distanceMeters(lat, lng, latNum, lngNum));
        return {
          ...rest,
          // Round to ~110m precision on public/nearby discovery responses so exact caregiver GPS is never exposed pre-booking.
          lat: Math.round(latNum * 1000) / 1000,
          lng: Math.round(lngNum * 1000) / 1000,
          distanceMeters: meters,
          etaMinutes: Math.max(1, Math.ceil(meters / metersPerMinute)),
        };
      })
      .filter((c) => c.distanceMeters <= maxDistanceMeters)
      .sort((a, b) => a.distanceMeters - b.distanceMeters);
    const page = nearby.slice((query.page - 1) * query.limit, query.page * query.limit);
    const nearbyCompletedMap = await this.completedVisitsCountMap(page.map((p) => p.id));
    const items = await Promise.all(
      page.map(async ({ photoKey, ...rest }) => ({
        ...rest,
        availableNow: (rest as { acceptingImmediate?: boolean }).acceptingImmediate ?? true,
        photoUrl: await this.photoUrlFor(photoKey),
        badge: resolveCaregiverBadge(rest.badgeOverride, {
          experienceYears: rest.experienceYears,
          ratingAverage: rest.ratingAverage,
          ratingCount: rest.ratingCount,
          completedVisits: nearbyCompletedMap.get(rest.id) ?? 0,
        }),
      })),
    );
    return paginate(items, query.page, query.limit, nearby.length);
  }

  /**
   * Record a decline / late-arrival / no-show strike. Crossing
   * caregiver.strikeThreshold auto-suspends the caregiver (reuses
   * VerificationStatus.SUSPENDED) and alerts both the caregiver and admins.
   */
  async recordStrike(
    caregiverId: string,
    reason: StrikeReason,
    bookingId?: string,
    options: { note?: string; actorId?: string } = {},
  ): Promise<void> {
    await this.prisma.caregiverStrike.create({
      data: { caregiverId, bookingId: bookingId ?? null, reason, note: options.note ?? null },
    });
    const profile = await this.prisma.caregiverProfile.update({
      where: { id: caregiverId },
      data: { strikeCount: { increment: 1 } },
    });
    await this.audit.log({
      actorId: options.actorId ?? null,
      action: 'caregiver.strike.recorded',
      entityType: 'CaregiverProfile',
      entityId: caregiverId,
      metadata: {
        reason,
        bookingId: bookingId ?? null,
        strikeCount: profile.strikeCount,
        manual: Boolean(options.actorId),
        note: options.note ?? null,
      },
    });
    await this.notifications?.notify({
      userId: profile.userId,
      event: 'caregiver.strike.recorded',
      payload: { reason, strikeCount: profile.strikeCount },
      message: `A strike (${reason.replace(/_/g, ' ').toLowerCase()}) was recorded on your account.`,
    });

    const threshold = await this.config.getNumber('caregiver.strikeThreshold');
    if (profile.strikeCount < threshold || profile.verificationStatus === VerificationStatus.SUSPENDED) {
      return;
    }
    await this.prisma.caregiverProfile.update({
      where: { id: caregiverId },
      data: { verificationStatus: VerificationStatus.SUSPENDED },
    });
    await this.audit.log({
      actorId: null,
      action: 'caregiver.auto_suspended',
      entityType: 'CaregiverProfile',
      entityId: caregiverId,
      metadata: { strikeCount: profile.strikeCount, threshold },
    });
    await this.notifications?.notify({
      userId: profile.userId,
      event: 'caregiver.suspended',
      payload: { strikeCount: profile.strikeCount },
      message: `Your account was suspended after reaching ${profile.strikeCount} strikes.`,
    });
    await this.notifications?.notifyAdmins({
      event: 'caregiver.suspended.admin',
      payload: { caregiverId, strikeCount: profile.strikeCount },
      message: `A caregiver was auto-suspended after ${profile.strikeCount} strikes.`,
    });
    this.realtime?.entityUpdated(
      { users: [profile.userId], roles: ['ADMIN'] },
      { type: 'caregiver', id: caregiverId, action: 'suspended', status: VerificationStatus.SUSPENDED },
    );
  }

  /** The caregiver's own strike history (reason/date), so they understand why they were struck/suspended. */
  async listOwnStrikes(user: AuthUser) {
    const profile = await this.prisma.caregiverProfile.findUnique({
      where: { userId: user.sub },
      select: { id: true },
    });
    if (!profile) {
      throw new NotFoundException('Caregiver profile not found');
    }
    return this.prisma.caregiverStrike.findMany({
      where: { caregiverId: profile.id },
      orderBy: { createdAt: 'desc' },
    });
  }
}

@ApiTags('Caregiver - Profile')
@ApiBearerAuth()
@Controller('caregiver')
export class CaregiverController {
  constructor(private readonly caregivers: CaregiversService) {}

  @Post('register')
  @ApiOperation({
    summary: 'Caregiver onboarding registration',
    description:
      'Registers caregiver profile with license, specialty, CNIC, and service cities. Initial status is PENDING admin verification. The account role changes from CUSTOMER to CAREGIVER (one role per account), so the response also carries a fresh accessToken/refreshToken pair for the new role. Returns 409 if a profile already exists.',
  })
  register(@CurrentUser() user: AuthUser, @Body() dto: RegisterCaregiverDto) {
    return this.caregivers.register(user, dto);
  }

  @Patch('location')
  @ApiOperation({
    summary: 'Update live location',
    description: 'Updates the caregiver\'s current GPS fix; used to judge proximity for immediate (ASAP) bookings.',
  })
  updateLocation(@CurrentUser() user: AuthUser, @Body() dto: UpdateLocationDto) {
    return this.caregivers.updateLocation(user, dto);
  }

  @Delete('location')
  @ApiOperation({
    summary: 'Stop sharing live location',
    description: "Clears the caregiver's last known GPS fix so location sharing is turned off entirely, not just paused on the client.",
  })
  stopSharingLocation(@CurrentUser() user: AuthUser) {
    return this.caregivers.stopSharingLocation(user);
  }

  @Put('available-now')
  @ApiOperation({
    summary: 'Toggle "available now" for immediate requests',
    description:
      'Opts in/out of immediate (ASAP / emergency) requests. While on, the caregiver shows in the nearby-now search only as long as the app keeps sending live fixes (PATCH /caregiver/location) no older than caregiver.availableNowMaxFixAgeMinutes and they are not mid-visit. Returns { acceptingImmediate, availableNow, locationUpdatedAt }.',
  })
  setAvailableNow(@CurrentUser() user: AuthUser, @Body() dto: SetAvailableNowDto) {
    return this.caregivers.setAvailableNow(user, dto);
  }

  @Get('profile')
  @ApiOperation({
    summary: 'Get my caregiver profile',
    description:
      'Returns the authenticated caregiver profile, verification status, uploaded documents, reviews, and masked CNIC.',
  })
  me(@CurrentUser() user: AuthUser) {
    return this.caregivers.getMine(user);
  }

  @Patch('profile')
  @ApiOperation({
    summary: 'Update caregiver profile',
    description: 'Updates bio, visit rates, service cities, and experience.',
  })
  update(@CurrentUser() user: AuthUser, @Body() dto: UpdateCaregiverProfileDto) {
    return this.caregivers.updateProfile(user, dto);
  }

  @Post('documents')
  @ApiConsumes('multipart/form-data')
  @ApiOperation({
    summary: 'Upload credential documents',
    description:
      'Uploads license certificates, degrees, or CNIC copies for admin verification review.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file', 'type'],
      properties: {
        file: { type: 'string', format: 'binary', description: 'Document file (PDF, PNG, JPG, max 10MB)' },
        type: {
          type: 'string',
          enum: ['LICENSE', 'CERTIFICATE', 'CNIC_COPY', 'OTHER'],
          example: 'LICENSE',
          description: 'Document category',
        },
      },
    },
  })
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: 10 * 1024 * 1024 } }),
  )
  uploadDocument(
    @CurrentUser() user: AuthUser,
    @Body('type') type: string,
    @UploadedFile() file: { originalname: string; mimetype: string; buffer: Buffer },
  ) {
    const allowed = ['LICENSE', 'CERTIFICATE', 'CNIC_COPY', 'OTHER'];
    const docType = allowed.includes(type) ? type : 'OTHER';
    return this.caregivers.uploadDocument(user, docType, file);
  }

  @Get('documents/:id/url')
  @ApiOperation({
    summary: 'Get presigned URL for document',
    description: 'Generates a short-lived secure URL to view or download an uploaded document.',
  })
  documentUrl(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.caregivers.documentUrl(user, id);
  }

  @Delete('documents/:id')
  @ApiOperation({
    summary: 'Delete a credential document',
    description: 'Removes a wrongly-uploaded document so it can be replaced. Only available before your profile is verified (APPROVED).',
  })
  deleteDocument(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.caregivers.deleteDocument(user, id);
  }

  @Post('photo')
  @ApiConsumes('multipart/form-data')
  @ApiOperation({
    summary: 'Upload profile photo',
    description: 'Uploads caregiver professional portrait photo (PNG/JPEG).',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file'],
      properties: {
        file: { type: 'string', format: 'binary', description: 'Profile photo file' },
      },
    },
  })
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: 10 * 1024 * 1024 } }),
  )
  uploadPhoto(
    @CurrentUser() user: AuthUser,
    @UploadedFile() file: { originalname: string; mimetype: string; buffer: Buffer },
  ) {
    return this.caregivers.uploadPhoto(user, file);
  }

  @Get('photo/url')
  @ApiOperation({
    summary: 'Get presigned URL for profile photo',
    description: 'Generates a secure presigned URL to view the caregiver photo.',
  })
  photoUrl(@CurrentUser() user: AuthUser) {
    return this.caregivers.photoUrl(user);
  }

  @Get('strikes')
  @ApiOperation({
    summary: 'View my strike history',
    description: 'Lists declines, late arrivals and no-shows recorded on the caregiver\'s own account, most recent first.',
  })
  listStrikes(@CurrentUser() user: AuthUser) {
    return this.caregivers.listOwnStrikes(user);
  }
}

@ApiTags('Customer - Discovery')
@Public()
@Controller('caregivers')
export class PublicCaregiverController {
  constructor(private readonly caregivers: CaregiversService) {}

  @Get()
  @ApiOperation({
    summary: 'Search verified caregivers',
    description:
      'Public search for verified, approved caregivers filtered by specialty and city. Cached in Redis for low-latency under 3G networks. The X-Cache header reports whether the page came from Redis (HIT) or PostgreSQL (MISS). With ?immediate=true&lat=&lng= it becomes the nearby-now (emergency) search: only caregivers available right now within booking.immediateMaxDistanceMeters, each with distanceMeters + etaMinutes, nearest first (X-Cache: BYPASS).',
  })
  async search(@Query() query: SearchQueryDto, @Res({ passthrough: true }) res: Response) {
    if (query.immediate && query.lat !== undefined && query.lng !== undefined) {
      res.setHeader('x-cache', 'BYPASS');
      return this.caregivers.searchNearbyNow(query);
    }
    const { result, cache } = await this.caregivers.search(query);
    res.setHeader('x-cache', cache);
    return result;
  }

  // Live-location (available-now) data is NOT exposed anonymously: unlike the public city
  // search above, nearby-now requires a signed-in user. Method-level override of the
  // controller's @Public() so the global JwtAuthGuard enforces a valid token here.
  @Get('nearby')
  @SetMetadata(IS_PUBLIC_KEY, false)
  @ApiOperation({
    summary: 'Nearby-now (emergency) search — authenticated',
    description:
      'Caregivers available right now within booking.immediateMaxDistanceMeters of lat/lng (both required), each with distanceMeters + etaMinutes, nearest first. Requires a signed-in user. Never cached.',
  })
  async nearby(@Query() query: SearchQueryDto, @Res({ passthrough: true }) res: Response) {
    res.setHeader('x-cache', 'BYPASS');
    return this.caregivers.searchNearbyNow(
      Object.assign(new SearchQueryDto(), query, { immediate: true }),
    );
  }

  @Get(':id')
  @ApiOperation({
    summary: 'Get public caregiver profile',
    description:
      'Public details for a verified caregiver: qualifications, ratings, rate per visit, bio, and weekly availability rules.',
  })
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.caregivers.getPublic(id);
  }
}

@Module({
  imports: [PlatformConfigModule, AuthModule, NotificationsModule],
  controllers: [CaregiverController, PublicCaregiverController],
  providers: [CaregiversService],
  exports: [CaregiversService],
})
export class CaregiversModule {}
