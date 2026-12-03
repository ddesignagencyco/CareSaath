import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Injectable,
  Module,
  NotFoundException,
  Param,
  Put,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiProperty,
  ApiTags,
} from '@nestjs/swagger';
import { IsNumber, Min } from 'class-validator';
import { Prisma, UserRole } from '../generated/prisma/client.js';
import { AuditService } from '../common/audit/audit.module.js';
import type { AuthUser } from '../common/decorators/current-user.decorator.js';
import { CurrentUser } from '../common/decorators/current-user.decorator.js';
import { Roles } from '../common/decorators/roles.decorator.js';
import { PrismaService } from '../common/prisma/prisma.service.js';
import { RedisService } from '../common/redis/redis.module.js';

/**
 * Operator-tunable platform settings (TRD §6.x). Values live in `PlatformConfig`
 * and are cached in Redis; env vars provide the fallback defaults. Consumers
 * read through `ConfigService.getNumber(...)` so a value can be changed by an
 * admin without a redeploy.
 */
export interface ConfigDefinition {
  key: string;
  /** Numeric env fallback (used when no DB row exists). */
  envVar: string;
  envDefault: number;
  description: string;
}

export const CONFIG_DEFINITIONS: ConfigDefinition[] = [
  {
    key: 'booking.respondWindowMinutes',
    envVar: 'BOOKING_RESPOND_WINDOW_MINUTES',
    envDefault: 60,
    description: 'Minutes a caregiver has to accept or decline a booking request (FR-CG5).',
  },
  {
    key: 'booking.cancelNoticeMinutes',
    envVar: 'BOOKING_CANCEL_NOTICE_MINUTES',
    envDefault: 0,
    description: 'Minimum notice (minutes) before the visit start within which a customer cannot cancel (FR-C13).',
  },
  {
    key: 'otp.ttlSeconds',
    envVar: 'OTP_TTL_SECONDS',
    envDefault: 300,
    description: 'Login OTP lifetime in seconds.',
  },
  {
    key: 'otp.checkinTtlSeconds',
    envVar: 'CHECKIN_OTP_TTL_SECONDS',
    envDefault: 600,
    description: 'Visit check-in OTP lifetime in seconds (FR-CG7).',
  },
  {
    key: 'retention.notificationDays',
    envVar: 'RETENTION_NOTIFICATION_DAYS',
    envDefault: 90,
    description: 'Days to keep delivered notifications before cleanup.',
  },
  {
    key: 'visit.geofenceRadiusMeters',
    envVar: 'VISIT_GEOFENCE_RADIUS_METERS',
    envDefault: 300,
    description: 'Maximum distance (metres) between a GPS check-in/check-out and the visit address; 0 disables the check.',
  },
  {
    key: 'visit.requirePaymentBeforeComplete',
    envVar: 'VISIT_REQUIRE_PAYMENT_BEFORE_COMPLETE',
    envDefault: 1,
    description: 'When 1, a visit cannot be completed until its payment is verified (cash: confirmed by both customer and caregiver; card: settled). 0 disables the check.',
  },
  {
    key: 'search.cacheTtlSeconds',
    envVar: 'SEARCH_CACHE_TTL_SECONDS',
    envDefault: 30,
    description: 'Redis TTL for cached public caregiver search results.',
  },
  {
    key: 'booking.immediateRespondWindowMinutes',
    envVar: 'BOOKING_IMMEDIATE_RESPOND_WINDOW_MINUTES',
    envDefault: 10,
    description: 'Minutes a caregiver has to accept or decline an immediate (ASAP) booking request.',
  },
  {
    key: 'booking.immediateMaxDistanceMeters',
    envVar: 'BOOKING_IMMEDIATE_MAX_DISTANCE_METERS',
    envDefault: 5000,
    description: 'Maximum distance (metres) between a caregiver\'s last known location and the visit address to request an immediate booking.',
  },
  {
    key: 'caregiver.availableNowMaxFixAgeMinutes',
    envVar: 'CAREGIVER_AVAILABLE_NOW_MAX_FIX_AGE_MINUTES',
    envDefault: 10,
    description: 'A caregiver with "available now" on only counts as available (nearby-now search) while their live GPS fix is at most this many minutes old.',
  },
  {
    key: 'booking.immediateAvgSpeedKmh',
    envVar: 'BOOKING_IMMEDIATE_AVG_SPEED_KMH',
    envDefault: 20,
    description: 'Average urban travel speed (km/h) used to estimate etaMinutes in the nearby-now caregiver search.',
  },
  {
    key: 'chat.deleteGraceMinutes',
    envVar: 'CHAT_DELETE_GRACE_MINUTES',
    envDefault: 60,
    description: 'Minutes after sending during which the sender may delete a chat message (it becomes a "message deleted" tombstone for everyone).',
  },
  {
    key: 'caregiver.strikeThreshold',
    envVar: 'CAREGIVER_STRIKE_THRESHOLD',
    envDefault: 3,
    description: 'Number of strikes (declined bookings, late arrivals, no-shows) before a caregiver is auto-suspended.',
  },
  {
    key: 'visit.lateArrivalGraceMinutes',
    envVar: 'VISIT_LATE_ARRIVAL_GRACE_MINUTES',
    envDefault: 15,
    description: 'Minutes past the visit time window start a caregiver may check in without it counting as a late-arrival strike.',
  },
  {
    key: 'visit.earlyArrivalGraceMinutes',
    envVar: 'VISIT_EARLY_ARRIVAL_GRACE_MINUTES',
    envDefault: 30,
    description: 'Minutes before the visit time window start a caregiver may start travel or check in. Earlier starts/check-ins are rejected on both web and mobile. 0 disables the check.',
  },
  {
    key: 'booking.immediateLockBeforeConfirmedMinutes',
    envVar: 'BOOKING_IMMEDIATE_LOCK_BEFORE_CONFIRMED_MINUTES',
    envDefault: 45,
    description: 'Minutes before a caregiver\'s next CONFIRMED scheduled visit within which they are excluded from new immediate (ASAP) bookings so scheduled patients are not missed; 0 disables.',
  },
  {
    key: 'visit.noShowGraceMinutes',
    envVar: 'VISIT_NO_SHOW_GRACE_MINUTES',
    envDefault: 30,
    description: 'Minutes past a CONFIRMED visit\'s window end before the automated sweep cancels the abandoned visit, frees the customer, and records a NO_SHOW strike; 0 disables.',
  },
  {
    key: 'caregiver.strikeOnExpiry',
    envVar: 'CAREGIVER_STRIKE_ON_EXPIRY',
    envDefault: 1,
    description: 'When 1, letting a requested booking expire without responding records a strike on the caregiver; 0 disables expiry strikes.',
  },
];

const CONFIG_CACHE_TTL_SECONDS = 60;
const CONFIG_CACHE_PREFIX = 'config:';
const CONFIG_BY_KEY = new Map(CONFIG_DEFINITIONS.map((d) => [d.key, d]));

export class SetConfigDto {
  @ApiProperty({ description: 'Numeric value for the setting.' })
  @IsNumber()
  @Min(0)
  value!: number;
}

@Injectable()
export class ConfigService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly audit: AuditService,
  ) {}

  private envDefault(def: ConfigDefinition): number {
    const raw = process.env[def.envVar];
    return raw !== undefined ? Number(raw) : def.envDefault;
  }

  /** Resolve a single numeric setting: Redis cache -> DB row -> env default. */
  async getNumber(key: string): Promise<number> {
    const def = CONFIG_BY_KEY.get(key);
    if (!def) {
      throw new Error(`Unknown config key: ${key}`);
    }
    const cacheKey = `${CONFIG_CACHE_PREFIX}${key}`;
    const cached = await this.redis.client.get(cacheKey);
    if (cached !== null) {
      return Number(cached);
    }
    const row = await this.prisma.platformConfig.findUnique({ where: { key } });
    const value = row ? this.coerce(row.value) : this.envDefault(def);
    await this.redis.client.set(cacheKey, String(value), 'EX', CONFIG_CACHE_TTL_SECONDS);
    return value;
  }

  private coerce(value: Prisma.JsonValue): number {
    if (typeof value === 'number') return value;
    if (typeof value === 'string') return Number(value);
    if (value && typeof value === 'object' && 'value' in value) {
      return Number((value as { value: unknown }).value);
    }
    return Number.NaN;
  }

  /** Effective values for every known setting (DB override or env default). */
  async resolved(): Promise<Array<ConfigDefinition & { value: number; overridden: boolean }>> {
    const rows = await this.prisma.platformConfig.findMany();
    const byKey = new Map(rows.map((r) => [r.key, r]));
    return CONFIG_DEFINITIONS.map((def) => {
      const row = byKey.get(def.key);
      return {
        ...def,
        value: row ? this.coerce(row.value) : this.envDefault(def),
        overridden: Boolean(row),
      };
    });
  }

  async set(admin: AuthUser, key: string, value: number): Promise<ConfigDefinition & { value: number }> {
    const def = CONFIG_BY_KEY.get(key);
    if (!def) {
      throw new NotFoundException(`Unknown config key: ${key}`);
    }
    if (!Number.isFinite(value) || value < 0) {
      throw new BadRequestException('Config value must be a non-negative number');
    }
    await this.prisma.platformConfig.upsert({
      where: { key },
      update: { value },
      create: { key, value },
    });
    await this.redis.client.del(`${CONFIG_CACHE_PREFIX}${key}`);
    await this.audit.log({
      actorId: admin.sub,
      action: 'config.updated',
      entityType: 'PlatformConfig',
      entityId: key,
      metadata: { value },
    });
    return { ...def, value };
  }

  /** Drop the admin override so the setting falls back to its env/default value. */
  async reset(admin: AuthUser, key: string): Promise<ConfigDefinition & { value: number; overridden: false }> {
    const def = CONFIG_BY_KEY.get(key);
    if (!def) {
      throw new NotFoundException(`Unknown config key: ${key}`);
    }
    await this.prisma.platformConfig.deleteMany({ where: { key } });
    await this.redis.client.del(`${CONFIG_CACHE_PREFIX}${key}`);
    await this.audit.log({
      actorId: admin.sub,
      action: 'config.reset',
      entityType: 'PlatformConfig',
      entityId: key,
    });
    return { ...def, value: this.envDefault(def), overridden: false };
  }
}

@ApiTags('Admin - Promos & Config')
@ApiBearerAuth()
@Roles(UserRole.ADMIN)
@Controller('admin/config')
export class AdminConfigController {
  constructor(private readonly config: ConfigService) {}

  @Get()
  @ApiOperation({
    summary: 'List platform runtime parameters',
    description: 'Retrieves tunable operational parameters (booking response windows, OTP TTLs, retention days).',
  })
  list() {
    return this.config.resolved();
  }

  @Put(':key')
  @ApiOperation({
    summary: 'Update platform parameter',
    description: 'Admin tunes an operational setting at runtime without requiring application restart.',
  })
  update(
    @CurrentUser() admin: AuthUser,
    @Param('key') key: string,
    @Body() dto: SetConfigDto,
  ) {
    return this.config.set(admin, key, dto.value);
  }

  @Delete(':key')
  @ApiOperation({
    summary: 'Reset platform parameter to its default',
    description: 'Removes the admin override so the setting returns to its environment/default value.',
  })
  reset(@CurrentUser() admin: AuthUser, @Param('key') key: string) {
    return this.config.reset(admin, key);
  }
}

@Module({
  controllers: [AdminConfigController],
  providers: [ConfigService],
  exports: [ConfigService],
})
export class PlatformConfigModule {}
