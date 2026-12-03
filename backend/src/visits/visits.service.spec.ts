import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BadRequestException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { VisitsService, distanceMeters } from './visits.module.js';
import type { AuthUser } from '../common/decorators/current-user.decorator.js';
import {
  createAuditMock,
  createNotificationsMock,
  createPrismaMock,
  createRedisMock,
  createSmsMock,
  wireTransaction,
} from '../../test/test-helpers.js';

const caregiver: AuthUser = { sub: 'u-cg', role: 'CAREGIVER', phone: '+923001234567' };
const customer: AuthUser = { sub: 'u-cust', role: 'CUSTOMER', phone: '+923000000001' };

function visitFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: 'v-1',
    bookingId: 'b-1',
    status: 'CONFIRMED',
    note: null,
    booking: {
      customerId: 'u-cust',
      customer: { id: 'u-cust', phone: '+923000000001' },
      patient: { medicalContext: null },
    },
    ...overrides,
  };
}

describe('distanceMeters', () => {
  it('is zero for identical points and ~111 km per degree of latitude', () => {
    expect(distanceMeters(31.5, 74.3, 31.5, 74.3)).toBe(0);
    expect(distanceMeters(31, 74, 32, 74)).toBeGreaterThan(110000);
    expect(distanceMeters(31, 74, 32, 74)).toBeLessThan(112000);
  });
});

describe('VisitsService transitions', () => {
  let prisma: ReturnType<typeof createPrismaMock>;
  let notifications: ReturnType<typeof createNotificationsMock>;
  let redis: ReturnType<typeof createRedisMock>;
  let sms: ReturnType<typeof createSmsMock>;
  let realtimeEmit: ReturnType<typeof vi.fn>;
  let service: VisitsService;
  let configGetNumber: (key: string) => Promise<number>;

  beforeEach(() => {
    prisma = createPrismaMock();
    notifications = createNotificationsMock();
    redis = createRedisMock();
    sms = createSmsMock();
    realtimeEmit = vi.fn();
    configGetNumber = async () => 600;
    wireTransaction(prisma);
    service = new VisitsService(
      prisma as never,
      createAuditMock() as never,
      notifications as never,
      redis as never,
      sms as never,
      { getNumber: (key: string) => configGetNumber(key) } as never,
      { recordStrike: vi.fn().mockResolvedValue(undefined) } as never,
      undefined,
      { emit: realtimeEmit, entityUpdated: vi.fn() } as never,
    );
    prisma.caregiverProfile.findUnique.mockResolvedValue({ id: 'cg-1' });
  });

  it('strips the customer phone from the caregiver-facing visit response', async () => {
    prisma.visit.findFirst.mockResolvedValue(visitFixture());
    const result = await service.getCaregiver(caregiver, 'v-1');
    expect(result.booking.customer).toEqual({ id: 'u-cust' });
    expect(result.booking.customer).not.toHaveProperty('phone');
  });

  describe('live location tracking', () => {
    function enRouteVisitFixture(overrides: Record<string, unknown> = {}) {
      return {
        status: 'EN_ROUTE',
        booking: {
          customerId: 'u-cust',
          address: { latitude: '31.5204', longitude: '74.3587' },
        },
        ...overrides,
      };
    }

    it('rejects a location push once the visit is no longer EN_ROUTE', async () => {
      prisma.visit.findFirst.mockResolvedValue(enRouteVisitFixture({ status: 'CHECKED_IN' }));
      await expect(
        service.updateLocation(caregiver, 'v-1', { lat: 31.52, lng: 74.36 }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('caches and relays a location fix to the customer only, while EN_ROUTE', async () => {
      prisma.visit.findFirst.mockResolvedValue(enRouteVisitFixture());

      await service.updateLocation(caregiver, 'v-1', { lat: 31.521, lng: 74.359 });

      expect(redis.client.set).toHaveBeenCalledWith(
        'visit:location:v-1',
        expect.stringContaining('"lat":31.521'),
        'EX',
        expect.any(Number),
      );
      expect(realtimeEmit).toHaveBeenCalledWith(
        { users: ['u-cust'] },
        'visit.location',
        expect.objectContaining({ visitId: 'v-1', lat: 31.521, lng: 74.359 }),
      );
    });

    it('returns the last cached fix to the owning customer', async () => {
      prisma.visit.findFirst.mockResolvedValue({ id: 'v-1' });
      redis.client.get.mockResolvedValue(
        JSON.stringify({ visitId: 'v-1', lat: 31.52, lng: 74.36, at: '2026-10-29T10:00:00.000Z', etaMinutes: 5 }),
      );
      await expect(service.getLocation(customer, 'v-1')).resolves.toMatchObject({ lat: 31.52 });
    });

    it('returns null once no fix is cached', async () => {
      prisma.visit.findFirst.mockResolvedValue({ id: 'v-1' });
      redis.client.get.mockResolvedValue(null);
      await expect(service.getLocation(customer, 'v-1')).resolves.toBeNull();
    });

    it('seeds a fallback ETA from the caregiver last-known fix while EN_ROUTE', async () => {
      prisma.visit.findFirst.mockResolvedValue({
        id: 'v-1',
        status: 'EN_ROUTE',
        booking: {
          address: { latitude: 31.5, longitude: 74.3 },
          caregiver: { currentLat: 31.52, currentLng: 74.33, locationUpdatedAt: new Date() },
        },
      });
      redis.client.get.mockResolvedValue(null);
      const res = await service.getLocation(customer, 'v-1');
      expect(res).toMatchObject({ visitId: 'v-1', estimate: true });
      expect(res?.etaMinutes).toBeGreaterThanOrEqual(0);
    });

    it('does not fall back to a stale ambient fix', async () => {
      prisma.visit.findFirst.mockResolvedValue({
        id: 'v-1',
        status: 'EN_ROUTE',
        booking: {
          address: { latitude: 31.5, longitude: 74.3 },
          caregiver: {
            currentLat: 31.52,
            currentLng: 74.33,
            locationUpdatedAt: new Date(Date.now() - 25 * 60 * 60_000),
          },
        },
      });
      redis.client.get.mockResolvedValue(null);
      await expect(service.getLocation(customer, 'v-1')).resolves.toBeNull();
    });

    it('returns null while EN_ROUTE when no real GPS has arrived at all', async () => {
      prisma.visit.findFirst.mockResolvedValue({
        id: 'v-1',
        status: 'EN_ROUTE',
        enRouteAt: new Date(),
        booking: {
          address: { latitude: 31.5, longitude: 74.3 },
          caregiver: { currentLat: null, currentLng: null, locationUpdatedAt: null },
        },
      });
      redis.client.get.mockResolvedValue(null);
      await expect(service.getLocation(customer, 'v-1')).resolves.toBeNull();
    });

    it('does not fall back before the caregiver is EN_ROUTE', async () => {
      prisma.visit.findFirst.mockResolvedValue({
        id: 'v-1',
        status: 'CONFIRMED',
        booking: {
          address: { latitude: 31.5, longitude: 74.3 },
          caregiver: { currentLat: 31.52, currentLng: 74.33, locationUpdatedAt: new Date() },
        },
      });
      redis.client.get.mockResolvedValue(null);
      await expect(service.getLocation(customer, 'v-1')).resolves.toBeNull();
    });

    it('404s getLocation for a visit the customer does not own', async () => {
      prisma.visit.findFirst.mockResolvedValue(null);
      await expect(service.getLocation(customer, 'v-1')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('purges the cached fix once the caregiver checks in', async () => {
      prisma.visit.findFirst.mockResolvedValue(visitFixture({ status: 'EN_ROUTE' }));
      prisma.visit.findUnique.mockResolvedValue(visitFixture({ status: 'EN_ROUTE' }));
      prisma.visit.update.mockResolvedValue({ id: 'v-1', status: 'CHECKED_IN' });
      prisma.visitStatusHistory.create.mockResolvedValue({});

      await service.checkIn(caregiver, 'v-1', { lat: 31.5204, lng: 74.3587 });

      expect(redis.client.del).toHaveBeenCalledWith('visit:location:v-1');
    });
  });

  it('throws when the visit is not assigned to the caregiver', async () => {
    prisma.visit.findFirst.mockResolvedValue(null);
    await expect(service.enRoute(caregiver, 'v-1')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('rejects an illegal transition', async () => {
    prisma.visit.findFirst.mockResolvedValue(visitFixture({ status: 'CONFIRMED' }));
    prisma.visit.findUnique.mockResolvedValue(visitFixture({ status: 'CONFIRMED' }));
    await expect(service.checkOut(caregiver, 'v-1', { lat: 1, lng: 2 })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('requires coordinates for a GPS check-in', async () => {
    prisma.visit.findFirst.mockResolvedValue(visitFixture({ status: 'EN_ROUTE' }));
    await expect(service.checkIn(caregiver, 'v-1', {})).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('moves EN_ROUTE -> CHECKED_IN and notifies the customer', async () => {
    prisma.visit.findFirst.mockResolvedValue(visitFixture({ status: 'EN_ROUTE' }));
    prisma.visit.findUnique.mockResolvedValue(visitFixture({ status: 'EN_ROUTE' }));
    prisma.visit.update.mockResolvedValue({ id: 'v-1', status: 'CHECKED_IN' });
    prisma.visitStatusHistory.create.mockResolvedValue({});

    const result = await service.checkIn(caregiver, 'v-1', { lat: 31.5, lng: 74.3 });

    expect(result).toMatchObject({ status: 'CHECKED_IN' });
    expect(prisma.visitStatusHistory.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ fromStatus: 'EN_ROUTE', toStatus: 'CHECKED_IN' }),
      }),
    );
    expect(notifications.notify).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'u-cust', event: 'visit.checked_in' }),
    );
  });

  it('refuses a second note on the same visit', async () => {
    prisma.visit.findFirst.mockResolvedValue(visitFixture({ note: { id: 'note-1' } }));
    await expect(
      service.submitNote(caregiver, 'v-1', { summary: 'done' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('issues a check-in OTP to the customer and stores it in Redis', async () => {
    prisma.visit.findFirst.mockResolvedValue(visitFixture({ status: 'EN_ROUTE' }));
    prisma.otpCode.create.mockResolvedValue({});

    const result = await service.requestCheckInOtp(caregiver, 'v-1');

    expect(result.sentTo).toBe('+923000000001');
    expect((result as { devCode?: string }).devCode).toBeUndefined();
    expect(redis.client.set).toHaveBeenCalled();
    expect(sms.sendOtp).toHaveBeenCalledWith(
      '+923000000001',
      expect.any(String),
      expect.objectContaining({ purpose: 'VISIT_CHECKIN', visitId: 'v-1', phone: '+923000000001' }),
    );
  });

  it('requires a fresh, nearby live fix before issuing a check-in OTP', async () => {
    const nearVisit = visitFixture({
      status: 'EN_ROUTE',
      booking: {
        customerId: 'u-cust',
        customer: { id: 'u-cust', phone: '+923000000001' },
        patient: { medicalContext: null },
        caregiverId: 'cg-1',
        address: { latitude: 31.5, longitude: 74.3 },
      },
    });
    prisma.visit.findFirst.mockResolvedValue(nearVisit);
    prisma.otpCode.create.mockResolvedValue({});

    // No live fix at all → the OTP must not be issued.
    prisma.caregiverProfile.findUnique.mockResolvedValue({ id: 'cg-1' });
    await expect(service.requestCheckInOtp(caregiver, 'v-1')).rejects.toThrow(
      /live location is unavailable/,
    );

    // A fix older than 24h is too stale to prove doorstep arrival.
    prisma.caregiverProfile.findUnique.mockResolvedValue({
      id: 'cg-1',
      currentLat: 31.5,
      currentLng: 74.3,
      locationUpdatedAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
    });
    await expect(service.requestCheckInOtp(caregiver, 'v-1')).rejects.toThrow(
      /location is out of date/,
    );

    // A fresh fix at the address allows the OTP.
    prisma.caregiverProfile.findUnique.mockResolvedValue({
      id: 'cg-1',
      currentLat: 31.5,
      currentLng: 74.3,
      locationUpdatedAt: new Date(),
    });
    await expect(service.requestCheckInOtp(caregiver, 'v-1')).resolves.toMatchObject({
      sentTo: '+923000000001',
    });
  });

  it('accepts the mobile per-visit GPS stream even with no ambient profile fix', async () => {
    const nearVisit = visitFixture({
      status: 'EN_ROUTE',
      booking: {
        customerId: 'u-cust',
        customer: { id: 'u-cust', phone: '+923000000001' },
        patient: { medicalContext: null },
        caregiverId: 'cg-1',
        address: { latitude: 31.5, longitude: 74.3 },
      },
    });
    prisma.visit.findFirst.mockResolvedValue(nearVisit);
    prisma.otpCode.create.mockResolvedValue({});
    // Mobile never persists an ambient fix — only the per-visit Redis stream.
    prisma.caregiverProfile.findUnique.mockResolvedValue({ id: 'cg-1' });
    redis.client.get.mockResolvedValue(JSON.stringify({
      visitId: 'v-1',
      lat: 31.5,
      lng: 74.3,
      at: new Date().toISOString(),
      etaMinutes: 1,
    }));

    await expect(service.requestCheckInOtp(caregiver, 'v-1')).resolves.toMatchObject({
      sentTo: '+923000000001',
    });
    expect(redis.client.get).toHaveBeenCalledWith('visit:location:v-1');

    // The streamed fix must still be near the address, not just present.
    redis.client.get.mockResolvedValue(JSON.stringify({
      visitId: 'v-1', lat: 31.6, lng: 74.4, at: new Date().toISOString(),
    }));
    await expect(service.requestCheckInOtp(caregiver, 'v-1')).rejects.toThrow(
      /from the visit address/,
    );
  });

  it('rejects an early check-in using the configured grace window', async () => {
    configGetNumber = async (key) =>
      key === 'visit.earlyArrivalGraceMinutes' ? 15 : 600;
    const start = new Date(Date.now() + 3 * 60 * 60 * 1000);
    const startPkt = new Date(start.getTime() + 5 * 60 * 60 * 1000);
    const timeWindowStart =
      `${String(startPkt.getUTCHours()).padStart(2, '0')}:${String(startPkt.getUTCMinutes()).padStart(2, '0')}`;
    const v = visitFixture({
      status: 'EN_ROUTE',
      scheduledDate: new Date(`${startPkt.toISOString().slice(0, 10)}T00:00:00.000Z`),
      timeWindowStart,
      booking: {
        customerId: 'u-cust',
        customer: { id: 'u-cust', phone: '+923000000001' },
        patient: { medicalContext: null },
        address: { latitude: 31.5, longitude: 74.3 },
      },
    });
    prisma.visit.findFirst.mockResolvedValue(v);

    await expect(
      service.checkIn(caregiver, 'v-1', { lat: 31.5, lng: 74.3 }),
    ).rejects.toThrow(/only 15 minutes before the visit starts/);
    expect(prisma.visit.update).not.toHaveBeenCalled();
  });

  it('rejects a check-in OTP request on a completed visit', async () => {
    prisma.visit.findFirst.mockResolvedValue(visitFixture({ status: 'COMPLETED' }));
    await expect(service.requestCheckInOtp(caregiver, 'v-1')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('rejects an OTP check-in when no code was requested', async () => {
    prisma.visit.findFirst.mockResolvedValue(visitFixture({ status: 'EN_ROUTE' }));
    redis.client.get.mockResolvedValue(null);
    await expect(
      service.checkIn(caregiver, 'v-1', { method: 'OTP', code: '123456' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('accepts a matching OTP check-in and consumes the code', async () => {
    prisma.visit.findFirst.mockResolvedValue(visitFixture({ status: 'EN_ROUTE' }));
    prisma.visit.findUnique.mockResolvedValue(visitFixture({ status: 'EN_ROUTE' }));
    prisma.visit.update.mockResolvedValue({ id: 'v-1', status: 'CHECKED_IN' });
    // sha256('123456')
    const hash = '8d969eef6ecad3c29a3a629280e686cf0c3f5d5a86aff3ca12020c923adc6c92';
    redis.client.get.mockResolvedValue(hash);
    redis.client.incr.mockResolvedValue(1);
    prisma.otpCode.updateMany.mockResolvedValue({ count: 1 });

    const result = await service.checkIn(caregiver, 'v-1', { method: 'OTP', code: '123456' });

    expect(result).toMatchObject({ status: 'CHECKED_IN' });
    expect(redis.client.del).toHaveBeenCalled();
    expect(prisma.otpCode.updateMany).toHaveBeenCalled();
  });

  it('rejects a GPS check-in outside the geofence', async () => {
    const withAddress = visitFixture({ status: 'EN_ROUTE' });
    (withAddress.booking as Record<string, unknown>)['address'] = { latitude: 31.5, longitude: 74.3 };
    prisma.visit.findFirst.mockResolvedValue(withAddress);
    await expect(
      service.checkIn(caregiver, 'v-1', { lat: 31.6, lng: 74.3 }),
    ).rejects.toThrow(/from the visit address/);
    expect(prisma.visit.update).not.toHaveBeenCalled();
  });

  it('forgives GPS drift up to the device accuracy, but a capped accuracy cannot defeat a distant fix', async () => {
    const base = () => {
      const v = visitFixture({ status: 'EN_ROUTE' });
      (v.booking as Record<string, unknown>)['address'] = { latitude: 31.5, longitude: 74.3 };
      return v;
    };
    // ~650 m due north of the address (1° latitude ≈ 111_320 m); radius is 600 m.
    const far = { lat: 31.5 + 650 / 111_320, lng: 74.3 };

    // No accuracy hint → just outside the radius → rejected.
    prisma.visit.findFirst.mockResolvedValue(base());
    await expect(service.checkIn(caregiver, 'v-1', far)).rejects.toThrow(/from the visit address/);

    // A 75 m-accurate fix is forgiven and the check-in proceeds.
    prisma.visit.findFirst.mockResolvedValue(base());
    prisma.visit.findUnique.mockResolvedValue(base());
    prisma.visit.update.mockResolvedValue({ id: 'v-1', status: 'CHECKED_IN' });
    prisma.visitStatusHistory.create.mockResolvedValue({});
    await expect(service.checkIn(caregiver, 'v-1', { ...far, accuracy: 75 })).resolves.toMatchObject({ status: 'CHECKED_IN' });

    // A genuinely distant fix is still rejected even with an absurd accuracy (cap).
    prisma.visit.findFirst.mockResolvedValue(base());
    await expect(
      service.checkIn(caregiver, 'v-1', { lat: 31.5 + 1000 / 111_320, lng: 74.3, accuracy: 100_000 }),
    ).rejects.toThrow(/from the visit address/);
  });

  it('does not burn the check-in OTP when the visit is not EN_ROUTE', async () => {
    prisma.visit.findFirst.mockResolvedValue(visitFixture({ status: 'CONFIRMED' }));
    await expect(
      service.checkIn(caregiver, 'v-1', { method: 'OTP', code: '123456' }),
    ).rejects.toThrow('Cannot move visit from CONFIRMED to CHECKED_IN');
    expect(redis.client.get).not.toHaveBeenCalled();
    expect(redis.client.del).not.toHaveBeenCalled();
  });

  it('requires a valid code for an OTP check-out', async () => {
    prisma.visit.findFirst.mockResolvedValue(visitFixture({ status: 'IN_PROGRESS' }));
    redis.client.get.mockResolvedValue(null);
    await expect(
      service.checkOut(caregiver, 'v-1', { method: 'OTP' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('completes the booking once its last open visit is completed', async () => {
    prisma.visit.findFirst.mockResolvedValue(visitFixture({ status: 'CHECKED_OUT' }));
    prisma.visit.findUnique.mockResolvedValue(visitFixture({ status: 'CHECKED_OUT' }));
    prisma.visit.update.mockResolvedValue({ id: 'v-1', status: 'COMPLETED' });
    prisma.visit.count.mockResolvedValue(0);
    prisma.booking.updateMany.mockResolvedValue({ count: 1 });
    prisma.payment.findMany.mockResolvedValue([{ status: 'PAID', method: 'CASH' }]);

    await service.submitNote(caregiver, 'v-1', { summary: 'done' });

    expect(prisma.booking.updateMany).toHaveBeenCalledWith({
      where: { id: 'b-1', status: 'CONFIRMED' },
      data: { status: 'COMPLETED' },
    });
  });

  describe('late-arrival strikes', () => {
    function makeLateCheckFixture(scheduledDate: Date, timeWindowStart: string) {
      return visitFixture({
        status: 'EN_ROUTE',
        scheduledDate,
        timeWindowStart,
        booking: {
          customerId: 'u-cust',
          customer: { id: 'u-cust', phone: '+923000000001' },
          patient: { medicalContext: null },
          caregiver: { id: 'cg-1' },
        },
      });
    }

    it('does not strike a caregiver who checks in within the grace period', async () => {
      const caregivers = { recordStrike: vi.fn().mockResolvedValue(undefined) };
      const graceService = new VisitsService(
        prisma as never,
        createAuditMock() as never,
        notifications as never,
        redis as never,
        sms as never,
        { getNumber: (key: string) => Promise.resolve(key === 'visit.lateArrivalGraceMinutes' ? 15 : 0) } as never,
        caregivers as never,
      );
      const now = new Date();
      // Scheduled start == this instant's own Pakistan hour:minute, so "now" is always on time.
      const nowPkt = new Date(now.getTime() + 5 * 60 * 60 * 1000);
      const timeWindowStart = `${nowPkt.getUTCHours().toString().padStart(2, '0')}:${nowPkt.getUTCMinutes().toString().padStart(2, '0')}`;
      const fixture = makeLateCheckFixture(new Date(`${nowPkt.toISOString().slice(0, 10)}T00:00:00.000Z`), timeWindowStart);
      prisma.visit.findFirst.mockResolvedValue(fixture);
      prisma.visit.findUnique.mockResolvedValue(fixture);
      prisma.visit.update.mockResolvedValue({ id: 'v-1', status: 'CHECKED_IN' });

      await graceService.checkIn(caregiver, 'v-1', { lat: 31.5, lng: 74.3 });

      expect(caregivers.recordStrike).not.toHaveBeenCalled();
    });

    it('records a LATE_ARRIVAL strike when check-in is well past the window + grace', async () => {
      const caregivers = { recordStrike: vi.fn().mockResolvedValue(undefined) };
      const lateService = new VisitsService(
        prisma as never,
        createAuditMock() as never,
        notifications as never,
        redis as never,
        sms as never,
        { getNumber: (key: string) => Promise.resolve(key === 'visit.lateArrivalGraceMinutes' ? 15 : 0) } as never,
        caregivers as never,
      );
      // Scheduled for two hours before "now", so check-in is far past the 15-minute grace.
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
      const fixture = makeLateCheckFixture(
        twoHoursAgo,
        `${twoHoursAgo.getUTCHours().toString().padStart(2, '0')}:00`,
      );
      prisma.visit.findFirst.mockResolvedValue(fixture);
      prisma.visit.findUnique.mockResolvedValue(fixture);
      prisma.visit.update.mockResolvedValue({ id: 'v-1', status: 'CHECKED_IN' });

      await lateService.checkIn(caregiver, 'v-1', { lat: 31.5, lng: 74.3 });

      expect(caregivers.recordStrike).toHaveBeenCalledWith('cg-1', 'LATE_ARRIVAL', 'b-1');
    });
  });

  describe('payment gate on completion', () => {
    const completable = () => {
      prisma.visit.findFirst.mockResolvedValue(visitFixture({ status: 'CHECKED_OUT' }));
      prisma.visit.findUnique.mockResolvedValue(visitFixture({ status: 'CHECKED_OUT' }));
      prisma.visit.update.mockResolvedValue({ id: 'v-1', status: 'COMPLETED' });
      prisma.visit.count.mockResolvedValue(1);
    };

    it('blocks completion when no payment exists', async () => {
      completable();
      prisma.payment.findMany.mockResolvedValue([]);
      await expect(service.submitNote(caregiver, 'v-1', { summary: 'done' })).rejects.toThrow(
        /no payment has been made/,
      );
      expect(prisma.visit.update).not.toHaveBeenCalled();
      expect(prisma.visitNote.create).not.toHaveBeenCalled();
    });

    it.each([
      [{ customerConfirmedAt: null, caregiverConfirmedAt: null }, /neither the customer nor the caregiver/],
      [{ customerConfirmedAt: new Date(), caregiverConfirmedAt: null }, /caregiver has not confirmed receiving/],
      [{ customerConfirmedAt: null, caregiverConfirmedAt: new Date() }, /customer has not confirmed handing over/],
    ])('blocks completion while cash is only confirmed by one side', async (confirmations, message) => {
      completable();
      prisma.payment.findMany.mockResolvedValue([{ status: 'PENDING', method: 'CASH', ...confirmations }]);
      await expect(service.submitNote(caregiver, 'v-1', { summary: 'done' })).rejects.toThrow(message);
      expect(prisma.visit.update).not.toHaveBeenCalled();
    });

    it('blocks completion while a card payment is unsettled', async () => {
      completable();
      prisma.payment.findMany.mockResolvedValue([{ status: 'PENDING', method: 'CARD' }]);
      await expect(service.submitNote(caregiver, 'v-1', { summary: 'done' })).rejects.toThrow(
        /card payment has not been completed/,
      );
    });

    it('allows completion once the payment is PAID', async () => {
      completable();
      prisma.payment.findMany.mockResolvedValue([{ status: 'PAID', method: 'CASH' }]);
      await expect(service.submitNote(caregiver, 'v-1', { summary: 'done' })).resolves.toBeDefined();
    });

    it('can be switched off with visit.requirePaymentBeforeComplete = 0', async () => {
      completable();
      const lenient = new VisitsService(
        prisma as never,
        createAuditMock() as never,
        notifications as never,
        redis as never,
        sms as never,
        { getNumber: () => Promise.resolve(0) } as never,
        { recordStrike: vi.fn().mockResolvedValue(undefined) } as never,
      );
      await expect(lenient.submitNote(caregiver, 'v-1', { summary: 'done' })).resolves.toBeDefined();
      expect(prisma.payment.findMany).not.toHaveBeenCalled();
    });
  });

  it('keeps the booking open while other visits are still pending', async () => {
    prisma.visit.findFirst.mockResolvedValue(visitFixture({ status: 'CHECKED_OUT' }));
    prisma.visit.findUnique.mockResolvedValue(visitFixture({ status: 'CHECKED_OUT' }));
    prisma.visit.update.mockResolvedValue({ id: 'v-1', status: 'COMPLETED' });
    prisma.visit.count.mockResolvedValue(2);
    prisma.payment.findMany.mockResolvedValue([{ status: 'PAID', method: 'CARD' }]);

    await service.submitNote(caregiver, 'v-1', { summary: 'done' });

    expect(prisma.booking.updateMany).not.toHaveBeenCalled();
  });

  it('blocks starting EN_ROUTE on a second visit while another visit is active or CHECKED_OUT', async () => {
    prisma.visit.count.mockResolvedValue(1);
    await expect(service.enRoute(caregiver, 'v-2')).rejects.toThrow(/pending checkout/);
    expect(prisma.visit.update).not.toHaveBeenCalled();
  });

  it('re-checks active visits inside the enRoute transaction lock to block double-start races', async () => {
    prisma.visit.count.mockResolvedValue(0);
    prisma.visit.findFirst.mockResolvedValue(visitFixture({ id: 'v-2', bookingId: 'b-2', status: 'CONFIRMED' }));
    prisma.visit.findUnique.mockResolvedValue({
      ...visitFixture({ id: 'v-2', bookingId: 'b-2', status: 'CONFIRMED' }),
      booking: {
        ...visitFixture().booking,
        caregiver: { id: 'cg-1', userId: 'u-cg', user: { fullName: 'Dr. Test' } },
      },
    });
    prisma.$transaction.mockImplementation(async (cb: (tx: unknown) => unknown) =>
      cb({
        $executeRaw: vi.fn().mockResolvedValue(0),
        visit: { count: vi.fn().mockResolvedValue(1), update: vi.fn() },
        visitStatusHistory: { create: vi.fn() },
      }),
    );

    await expect(service.enRoute(caregiver, 'v-2')).rejects.toThrow(/active visit or pending checkout/);
  });

  it('blocks starting travel (enRoute) more than 30 minutes before a future scheduled visit', async () => {
    const futureDate = new Date(Date.now() + 3 * 24 * 3600_000);
    const futureVisit = {
      ...visitFixture({ id: 'v-future', status: 'CONFIRMED', scheduledDate: futureDate, timeWindowStart: '09:00' }),
      booking: {
        ...visitFixture().booking,
        isImmediate: false,
        caregiver: { id: 'cg-1', userId: 'u-cg', user: { fullName: 'Dr. Test' } },
      },
    };
    prisma.visit.count.mockResolvedValue(0);
    prisma.visit.findFirst.mockResolvedValue(futureVisit);
    prisma.visit.findUnique.mockResolvedValue(futureVisit);

    await expect(service.enRoute(caregiver, 'v-future')).rejects.toThrow(/start travel only 30 minutes before/i);
  });
});
