import { BadRequestException, ConflictException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BookingStatus,
  BookingType,
  CareOfferStatus,
  CareRequestStatus,
  Specialty,
  VerificationStatus,
  VisitStatus,
} from '../generated/prisma/client.js';
import type { AuthUser } from '../common/decorators/current-user.decorator.js';
import {
  createAuditMock,
  createConfigMock,
  createNotificationsMock,
  createPrismaMock,
  createStorageMock,
  wireTransaction,
} from '../../test/test-helpers.js';
import { CareRequestsService, radiusForElapsedSeconds } from './care-requests.module.js';

const customer: AuthUser = { sub: 'cust-1', role: 'CUSTOMER', phone: '+923001112233' };
const caregiverUser: AuthUser = { sub: 'u-cg-1', role: 'CAREGIVER', phone: '+923004445566' };

function makeService() {
  const prisma = createPrismaMock();
  wireTransaction(prisma);
  const audit = createAuditMock();
  const storage = createStorageMock();
  const config = createConfigMock({
    'caregiver.availableNowMaxFixAgeMinutes': 10,
    'booking.immediateAvgSpeedKmh': 30,
    'booking.immediateLockBeforeConfirmedMinutes': 45,
  });
  const notifications = createNotificationsMock();
  const realtime = { emit: vi.fn(), entityUpdated: vi.fn() };
  const service = new CareRequestsService(
    prisma as never,
    audit as never,
    storage as never,
    config as never,
    notifications as never,
    realtime as never,
  );
  return { service, prisma, audit, notifications, realtime };
}

describe('radiusForElapsedSeconds', () => {
  it('progresses every 2 minutes from 0-5 km to 10 km to 15 km to 50 km global', () => {
    expect(radiusForElapsedSeconds(0)).toBe(5_000);
    expect(radiusForElapsedSeconds(119)).toBe(5_000);
    expect(radiusForElapsedSeconds(120)).toBe(10_000);
    expect(radiusForElapsedSeconds(239)).toBe(10_000);
    expect(radiusForElapsedSeconds(240)).toBe(15_000);
    expect(radiusForElapsedSeconds(360)).toBe(50_000);
    expect(radiusForElapsedSeconds(540)).toBe(50_000);
  });
});

describe('CareRequestsService', () => {
  beforeEach(() => vi.clearAllMocks());

  it('computes dynamic min/max/suggested fee guide and preset chips from registered caregivers', async () => {
    const { service, prisma } = makeService();
    prisma.caregiverProfile.findMany.mockResolvedValue([
      { ratePerVisit: 60000, minRatePerVisit: 60000, maxRatePerVisit: 100000 },
      { ratePerVisit: 120000, minRatePerVisit: 100000, maxRatePerVisit: 150000 },
      { ratePerVisit: 150000, minRatePerVisit: 120000, maxRatePerVisit: 150000 },
    ]);

    const guide = await service.getFeeGuide(Specialty.NURSING, 'Lahore');
    expect(guide).toMatchObject({
      specialty: Specialty.NURSING,
      minRate: 60000,
      maxRate: 150000,
      suggestedRate: 120000,
      caregiverCount: 3,
    });
    expect(guide.presets[0]).toBe(60000);
    expect(guide.presets[guide.presets.length - 1]).toBe(150000);
    expect(guide.rateBands).toHaveLength(3);
  });

  it('rejects creating a broadcast below the registered specialty minimum rate', async () => {
    const { service, prisma } = makeService();
    prisma.patientProfile.findFirst.mockResolvedValue({ id: 'pat-1', ownerUserId: 'cust-1' });
    prisma.address.findFirst.mockResolvedValue({
      id: 'addr-1',
      userId: 'cust-1',
      city: 'Lahore',
      latitude: 31.5204,
      longitude: 74.3587,
    });
    prisma.caregiverProfile.findMany.mockResolvedValue([
      { ratePerVisit: 120000, minRatePerVisit: 100000, maxRatePerVisit: 200000 },
    ]);

    await expect(
      service.createCustomerRequest(customer, {
        patientId: 'pat-1',
        addressId: 'addr-1',
        specialty: Specialty.DOCTOR,
        offeredRate: 70000,
      }),
    ).rejects.toThrow(/minimum caregiver fee/i);
  });

  it('creates an OPEN broadcast at 5 km, allows regular non-overlapping coexistence, and pings online caregivers', async () => {
    const { service, prisma, realtime, notifications } = makeService();
    prisma.patientProfile.findFirst.mockResolvedValue({ id: 'pat-1', ownerUserId: 'cust-1', name: 'Ali' });
    prisma.address.findFirst.mockResolvedValue({
      id: 'addr-1',
      userId: 'cust-1',
      label: 'Home',
      addressLine: 'Street 4',
      city: 'Lahore',
      latitude: 31.5204,
      longitude: 74.3587,
    });
    prisma.payment.findFirst.mockResolvedValue(null);
    prisma.visit.findFirst.mockResolvedValue(null);
    prisma.careRequest.findFirst.mockResolvedValue(null);
    prisma.booking.findFirst.mockResolvedValue(null);

    const createdRow = {
      id: 'req-1',
      customerId: 'cust-1',
      patientId: 'pat-1',
      addressId: 'addr-1',
      specialty: Specialty.DOCTOR,
      offeredRate: 250000,
      notes: 'High fever',
      lat: 31.5204,
      lng: 74.3587,
      city: 'Lahore',
      currentRadiusMeters: 5000,
      maxRadiusMeters: 50000,
      status: CareRequestStatus.OPEN,
      acceptedOfferId: null,
      bookingId: null,
      expiresAt: new Date(Date.now() + 300_000),
      createdAt: new Date(),
      patient: { id: 'pat-1', name: 'Ali' },
      address: { id: 'addr-1', label: 'Home', addressLine: 'Street 4', city: 'Lahore' },
      offers: [],
    };
    prisma.careRequest.create.mockResolvedValue(createdRow);
    prisma.caregiverProfile.findMany.mockResolvedValue([
      {
        id: 'cg-1',
        userId: 'u-cg-1',
        specialty: Specialty.DOCTOR,
        serviceArea: { cities: ['Lahore'] },
        currentLat: 31.5304,
        currentLng: 74.3587,
      },
      {
        id: 'cg-far',
        userId: 'u-cg-far',
        specialty: Specialty.DOCTOR,
        serviceArea: { cities: ['Lahore'] },
        currentLat: 31.65,
        currentLng: 74.3587,
      },
    ]);

    const res = await service.createCustomerRequest(customer, {
      patientId: 'pat-1',
      addressId: 'addr-1',
      specialty: Specialty.DOCTOR,
      offeredRate: 250000,
      notes: 'High fever',
    });

    expect(res.currentRadiusMeters).toBe(5000);
    expect(res.onlineNotifiedCount).toBe(1);
    expect(realtime.emit).toHaveBeenCalledWith(
      { users: ['u-cg-1'] },
      'care_request.new',
      expect.objectContaining({ requestId: 'req-1', offeredRate: 250000 }),
    );
    expect(notifications.notify).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'u-cg-1', event: 'care_request.new' }),
    );
  });

  it('blocks broadcast creation if the customer has a live visit or overlapping regular visit', async () => {
    const { service, prisma } = makeService();
    prisma.patientProfile.findFirst.mockResolvedValue({ id: 'pat-1', ownerUserId: 'cust-1' });
    prisma.address.findFirst.mockResolvedValue({
      id: 'addr-1',
      userId: 'cust-1',
      city: 'Lahore',
      latitude: 31.5204,
      longitude: 74.3587,
    });
    prisma.payment.findFirst.mockResolvedValue(null);
    prisma.visit.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'v-overlap' });
    prisma.careRequest.findFirst.mockResolvedValue(null);
    prisma.booking.findFirst.mockResolvedValue(null);

    await expect(
      service.createCustomerRequest(customer, {
        patientId: 'pat-1',
        addressId: 'addr-1',
        specialty: Specialty.NURSING,
        offeredRate: 200000,
      }),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'CUSTOMER_SCHEDULE_OVERLAP' }),
    });
  });

  it('allows an online caregiver to submit a counter-offer above minRatePerVisit and notifies customer', async () => {
    const { service, prisma, realtime, notifications } = makeService();
    prisma.caregiverProfile.findUnique.mockResolvedValue({
      id: 'cg-1',
      userId: 'u-cg-1',
      specialty: Specialty.DOCTOR,
      verificationStatus: VerificationStatus.APPROVED,
      acceptingImmediate: true,
      currentLat: 31.53,
      currentLng: 74.3587,
      locationUpdatedAt: new Date(),
      minRatePerVisit: 200000,
      maxRatePerVisit: 400000,
      serviceArea: { cities: ['Lahore'] },
      user: { id: 'u-cg-1', fullName: 'Dr. Ayesha' },
    });
    prisma.visit.count.mockResolvedValue(0);
    prisma.careRequest.findUnique.mockResolvedValue({
      id: 'req-1',
      customerId: 'cust-1',
      specialty: Specialty.DOCTOR,
      offeredRate: 220000,
      lat: 31.5204,
      lng: 74.3587,
      city: 'Lahore',
      currentRadiusMeters: 5000,
      maxRadiusMeters: 50000,
      status: CareRequestStatus.OPEN,
      expiresAt: new Date(Date.now() + 240_000),
      createdAt: new Date(),
    });

    await expect(
      service.submitOffer(caregiverUser, 'req-1', { offeredRate: 150000 }),
    ).rejects.toBeInstanceOf(BadRequestException);

    prisma.careOffer.upsert.mockResolvedValue({
      id: 'off-1',
      requestId: 'req-1',
      caregiverId: 'cg-1',
      offeredRate: 280000,
      etaMinutes: 3,
      distanceMeters: 1067,
      status: CareOfferStatus.PENDING,
    });

    const offer = await service.submitOffer(caregiverUser, 'req-1', {
      offeredRate: 280000,
      note: 'On motorbike',
    });

    expect(offer).toMatchObject({ id: 'off-1', offeredRate: 280000 });
    expect(notifications.notify).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'cust-1', event: 'care_offer.received' }),
    );
    expect(realtime.emit).toHaveBeenCalledWith(
      { users: ['cust-1'] },
      'care_offer.upsert',
      expect.objectContaining({ requestId: 'req-1', offerId: 'off-1', offeredRate: 280000 }),
    );
  });

  it('atomically accepts one offer, confirms Booking + Visit, rejects other offers, and closes radar', async () => {
    const { service, prisma, realtime, notifications } = makeService();
    const reqRow = {
      id: 'req-1',
      customerId: 'cust-1',
      patientId: 'pat-1',
      addressId: 'addr-1',
      specialty: Specialty.DOCTOR,
      status: CareRequestStatus.OPEN,
      expiresAt: new Date(Date.now() + 180_000),
    };
    const offRow = {
      id: 'off-1',
      requestId: 'req-1',
      caregiverId: 'cg-1',
      offeredRate: 280000,
      status: CareOfferStatus.PENDING,
      expiresAt: new Date(Date.now() + 60_000),
      caregiver: { id: 'cg-1', userId: 'u-cg-1', specialty: Specialty.DOCTOR },
    };

    prisma.careRequest.findFirst.mockResolvedValue(reqRow);
    prisma.careOffer.findFirst.mockResolvedValue(offRow);
    prisma.visit.findFirst.mockResolvedValue(null);
    prisma.booking.create.mockResolvedValue({
      id: 'bk-won',
      rateSnapshot: 280000,
      status: BookingStatus.CONFIRMED,
      type: BookingType.SINGLE,
    });
    prisma.visit.create.mockResolvedValue({
      id: 'vis-won',
      bookingId: 'bk-won',
      status: VisitStatus.CONFIRMED,
    });
    prisma.careOffer.findMany.mockResolvedValue([{ caregiver: { userId: 'u-cg-2' } }]);

    const res = await service.acceptOffer(customer, 'req-1', 'off-1');

    expect(res).toMatchObject({
      requestId: 'req-1',
      offerId: 'off-1',
      bookingId: 'bk-won',
      visitId: 'vis-won',
      agreedRate: 280000,
    });
    expect(prisma.$executeRaw).toHaveBeenCalled();
    expect(prisma.careOffer.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { requestId: 'req-1', id: { not: 'off-1' }, status: CareOfferStatus.PENDING },
        data: { status: CareOfferStatus.REJECTED },
      }),
    );
    expect(prisma.careRequest.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'req-1' },
        data: expect.objectContaining({ status: CareRequestStatus.ACCEPTED, bookingId: 'bk-won' }),
      }),
    );
    expect(notifications.notify).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'u-cg-1', event: 'care_request.won' }),
    );
    expect(realtime.emit).toHaveBeenCalledWith(
      { users: ['u-cg-1'] },
      'care_request.closed',
      expect.objectContaining({ acceptedByMe: true, bookingId: 'bk-won', visitId: 'vis-won' }),
    );
    expect(realtime.emit).toHaveBeenCalledWith(
      { users: ['u-cg-2'] },
      'care_request.closed',
      expect.objectContaining({ acceptedByMe: false }),
    );
  });

  it('expands active requests over time in runSweep and expires timed-out requests', async () => {
    const { service, prisma, realtime } = makeService();
    const now = new Date('2026-12-03T10:00:00.000Z');
    prisma.careRequest.findMany.mockResolvedValue([
      {
        id: 'req-expand',
        status: CareRequestStatus.OPEN,
        createdAt: new Date(now.getTime() - 370_000),
        expiresAt: new Date(now.getTime() + 230_000),
        currentRadiusMeters: 5000,
        maxRadiusMeters: 50000,
        lat: 31.5204,
        lng: 74.3587,
        city: 'Lahore',
        specialty: Specialty.NURSING,
        offeredRate: 200000,
        notes: null,
      },
      {
        id: 'req-expired',
        status: CareRequestStatus.OPEN,
        createdAt: new Date(now.getTime() - 620_000),
        expiresAt: new Date(now.getTime() - 10_000),
        currentRadiusMeters: 50000,
        maxRadiusMeters: 50000,
        lat: 31.5204,
        lng: 74.3587,
        city: 'Lahore',
        specialty: Specialty.NURSING,
        offeredRate: 200000,
        notes: null,
      },
    ]);
    prisma.careRequest.updateMany.mockResolvedValue({ count: 1 });
    prisma.caregiverProfile.findMany.mockResolvedValue([]);
    prisma.careOffer.updateMany.mockResolvedValue({ count: 0 });

    const out = await service.runSweep(now);

    expect(out).toEqual({ expanded: 1, expired: 1 });
    expect(prisma.careRequest.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'req-expand', status: CareRequestStatus.OPEN, currentRadiusMeters: { lt: 50_000 } },
        data: { currentRadiusMeters: 50_000 },
      }),
    );
    expect(realtime.emit).toHaveBeenCalledWith(
      { roles: ['CAREGIVER'] },
      'care_request.closed',
      { requestId: 'req-expired', status: CareRequestStatus.EXPIRED },
    );
  });

  it('filters out caregivers whose minimum fee far exceeds the offered rate, and unlocks them when boosted', async () => {
    const { service, prisma, realtime } = makeService();
    prisma.caregiverProfile.findMany.mockResolvedValue([
      {
        id: 'cg-low',
        userId: 'u-low',
        specialty: Specialty.DOCTOR,
        ratePerVisit: 50000,
        minRatePerVisit: 50000,
        maxRatePerVisit: 80000,
        serviceArea: { cities: ['Lahore'] },
        currentLat: 31.525,
        currentLng: 74.3587,
      },
      {
        id: 'cg-senior',
        userId: 'u-senior',
        specialty: Specialty.DOCTOR,
        ratePerVisit: 250000,
        minRatePerVisit: 200000,
        maxRatePerVisit: 300000,
        serviceArea: { cities: ['Lahore'] },
        currentLat: 31.525,
        currentLng: 74.3587,
      },
    ]);
    prisma.patientProfile.findFirst.mockResolvedValue({ id: 'pat-1', ownerUserId: 'cust-1' });
    prisma.address.findFirst.mockResolvedValue({
      id: 'addr-1',
      userId: 'cust-1',
      city: 'Lahore',
      latitude: 31.5204,
      longitude: 74.3587,
    });
    prisma.payment.findFirst.mockResolvedValue(null);
    prisma.visit.findFirst.mockResolvedValue(null);
    prisma.careRequest.findFirst.mockResolvedValue(null);
    prisma.booking.findFirst.mockResolvedValue(null);
    prisma.careRequest.create.mockResolvedValue({
      id: 'req-rate',
      customerId: 'cust-1',
      patientId: 'pat-1',
      addressId: 'addr-1',
      specialty: Specialty.DOCTOR,
      offeredRate: 50000,
      notes: null,
      lat: 31.5204,
      lng: 74.3587,
      city: 'Lahore',
      currentRadiusMeters: 5000,
      maxRadiusMeters: 50000,
      status: CareRequestStatus.OPEN,
      acceptedOfferId: null,
      bookingId: null,
      expiresAt: new Date(Date.now() + 300_000),
      createdAt: new Date(),
      patient: { id: 'pat-1', name: 'Ali' },
      address: { id: 'addr-1', label: 'Home', addressLine: 'St 1', city: 'Lahore' },
      offers: [],
    });

    const created = await service.createCustomerRequest(customer, {
      patientId: 'pat-1',
      addressId: 'addr-1',
      specialty: Specialty.DOCTOR,
      offeredRate: 50000,
    });
    expect(created.onlineNotifiedCount).toBe(1);
    expect(realtime.emit).toHaveBeenCalledWith(
      { users: ['u-low'] },
      'care_request.new',
      expect.objectContaining({ requestId: 'req-rate' }),
    );

    prisma.careRequest.findFirst.mockResolvedValue({
      id: 'req-rate',
      customerId: 'cust-1',
      status: CareRequestStatus.OPEN,
      expiresAt: new Date(Date.now() + 240_000),
    });
    prisma.careRequest.update.mockResolvedValue({
      id: 'req-rate',
      customerId: 'cust-1',
      patientId: 'pat-1',
      addressId: 'addr-1',
      specialty: Specialty.DOCTOR,
      offeredRate: 150000,
      notes: null,
      lat: 31.5204,
      lng: 74.3587,
      city: 'Lahore',
      currentRadiusMeters: 5000,
      maxRadiusMeters: 50000,
      status: CareRequestStatus.OPEN,
      acceptedOfferId: null,
      bookingId: null,
      expiresAt: new Date(Date.now() + 240_000),
      createdAt: new Date(),
      patient: { id: 'pat-1', name: 'Ali' },
      address: { id: 'addr-1', label: 'Home', addressLine: 'St 1', city: 'Lahore' },
      offers: [],
    });
    await service.boostCustomerRate(customer, 'req-rate', { offeredRate: 150000 });
    expect(realtime.emit).toHaveBeenCalledWith(
      { users: ['u-low', 'u-senior'] },
      'care_request.updated',
      expect.objectContaining({ requestId: 'req-rate', offeredRate: 150000 }),
    );
  });

  it('broadcasts regular RECURRING plans to online caregivers even when emergency toggle is off, and creates all visits on accept', async () => {
    const { service, prisma, realtime } = makeService();
    prisma.patientProfile.findFirst.mockResolvedValue({ id: 'pat-1', ownerUserId: 'cust-1', name: 'Ali' });
    prisma.address.findFirst.mockResolvedValue({
      id: 'addr-1',
      userId: 'cust-1',
      label: 'Home',
      addressLine: 'Street 4',
      city: 'Lahore',
      latitude: 31.5204,
      longitude: 74.3587,
    });
    prisma.caregiverProfile.findMany
      .mockResolvedValueOnce([{ ratePerVisit: 120000, minRatePerVisit: 100000, maxRatePerVisit: 250000 }])
      .mockResolvedValueOnce([
        {
          id: 'cg-regular',
          userId: 'u-cg-reg',
          specialty: Specialty.PHYSIOTHERAPY,
          serviceArea: { cities: ['Lahore'] },
          currentLat: 31.525,
          currentLng: 74.3587,
          ratePerVisit: 120000,
          minRatePerVisit: 100000,
        },
      ]);
    prisma.payment.findFirst.mockResolvedValue(null);
    prisma.careRequest.findFirst.mockResolvedValue(null);
    prisma.visit.findFirst.mockResolvedValue(null);
    prisma.careRequest.create.mockResolvedValue({
      id: 'req-reg',
      customerId: 'cust-1',
      patientId: 'pat-1',
      addressId: 'addr-1',
      specialty: Specialty.PHYSIOTHERAPY,
      offeredRate: 150000,
      isUrgent: false,
      bookingType: BookingType.RECURRING,
      startDate: new Date('2026-12-07T00:00:00.000Z'),
      endDate: new Date('2026-12-11T00:00:00.000Z'),
      timeWindowStart: '10:00',
      timeWindowEnd: '11:00',
      recurrenceDays: [1, 3, 5],
      notes: 'Post-op physio',
      lat: 31.5204,
      lng: 74.3587,
      city: 'Lahore',
      currentRadiusMeters: 5000,
      maxRadiusMeters: 50000,
      status: CareRequestStatus.OPEN,
      acceptedOfferId: null,
      bookingId: null,
      expiresAt: new Date(Date.now() + 300_000),
      createdAt: new Date(),
      patient: { id: 'pat-1', name: 'Ali' },
      address: { id: 'addr-1', label: 'Home', addressLine: 'Street 4', city: 'Lahore' },
      offers: [],
    });

    const created = await service.createCustomerRequest(customer, {
      patientId: 'pat-1',
      addressId: 'addr-1',
      specialty: Specialty.PHYSIOTHERAPY,
      offeredRate: 150000,
      isUrgent: false,
      bookingType: BookingType.RECURRING,
      startDate: '2026-12-07',
      endDate: '2026-12-11',
      timeWindowStart: '10:00',
      timeWindowEnd: '11:00',
      recurrenceDays: [1, 3, 5],
      notes: 'Post-op physio',
    });

    expect(created.isUrgent).toBe(false);
    expect(created.bookingType).toBe(BookingType.RECURRING);
    expect(created.visitCount).toBe(3); // Mon Dec 7, Wed Dec 9, Fri Dec 11
    expect(created.onlineNotifiedCount).toBe(1);
    expect(realtime.emit).toHaveBeenCalledWith(
      { users: ['u-cg-reg'] },
      'care_request.new',
      expect.objectContaining({ requestId: 'req-reg', isUrgent: false, bookingType: BookingType.RECURRING }),
    );
  });

  it('shows scheduled/regular requests on caregiver radar while online even when emergency toggle is off, and hides urgent-only requests', async () => {
    const { service, prisma } = makeService();
    prisma.caregiverProfile.findUnique.mockResolvedValue({
      id: 'cg-1',
      userId: 'u-cg-1',
      specialty: Specialty.DOCTOR,
      verificationStatus: VerificationStatus.APPROVED,
      acceptingImmediate: false,
      currentLat: 31.522,
      currentLng: 74.3587,
      locationUpdatedAt: new Date(),
      minRatePerVisit: 100000,
      maxRatePerVisit: 300000,
      serviceArea: { cities: ['Lahore'] },
      user: { id: 'u-cg-1', fullName: 'Dr. Ayesha' },
    });
    prisma.visit.count.mockResolvedValue(0);
    prisma.visit.findFirst.mockResolvedValue(null);
    prisma.careRequest.findMany.mockResolvedValue([
      {
        id: 'req-urg',
        specialty: Specialty.DOCTOR,
        offeredRate: 200000,
        isUrgent: true,
        bookingType: BookingType.SINGLE,
        notes: null,
        lat: 31.5204,
        lng: 74.3587,
        city: 'Lahore',
        currentRadiusMeters: 5000,
        maxRadiusMeters: 50000,
        status: CareRequestStatus.OPEN,
        expiresAt: new Date(Date.now() + 240_000),
        createdAt: new Date(),
        patient: { name: 'Ali Hassan', gender: 'M' },
        address: { city: 'Lahore', addressLine: 'Street 1' },
        offers: [],
      },
      {
        id: 'req-sched',
        specialty: Specialty.DOCTOR,
        offeredRate: 200000,
        isUrgent: false,
        bookingType: BookingType.SINGLE,
        startDate: new Date('2026-12-07T00:00:00.000Z'),
        endDate: new Date('2026-12-07T00:00:00.000Z'),
        timeWindowStart: '10:00',
        timeWindowEnd: '12:00',
        recurrenceDays: [],
        notes: 'Checkup',
        lat: 31.5204,
        lng: 74.3587,
        city: 'Lahore',
        currentRadiusMeters: 5000,
        maxRadiusMeters: 50000,
        status: CareRequestStatus.OPEN,
        expiresAt: new Date(Date.now() + 240_000),
        createdAt: new Date(),
        patient: { name: 'Sara Khan', gender: 'F' },
        address: { city: 'Lahore', addressLine: 'Model Town' },
        offers: [],
      },
    ]);

    const radar = await service.getCaregiverRadar(caregiverUser);
    expect(radar.online).toBe(true);
    expect(radar.availableNow).toBe(false);
    expect(radar.items).toHaveLength(1);
    expect(radar.items[0]).toMatchObject({
      id: 'req-sched',
      isUrgent: false,
      // Radar rounds pre-acceptance coordinates to 3 decimals (~110m privacy zone).
      lat: 31.52,
      lng: 74.359,
      patientFirstName: 'Sara',
    });
  });

  it('blocks duplicate submitOffer while an active PENDING offer exists to prevent notification spam', async () => {
    const { service, prisma, notifications } = makeService();
    prisma.caregiverProfile.findUnique.mockResolvedValue({
      id: 'cg-1',
      userId: 'u-cg-1',
      specialty: Specialty.DOCTOR,
      verificationStatus: VerificationStatus.APPROVED,
      acceptingImmediate: true,
      locationUpdatedAt: new Date(),
      currentLat: 31.52,
      currentLng: 74.35,
      minRatePerVisit: 60000,
      maxRatePerVisit: 200000,
      serviceArea: { cities: ['Lahore'] },
      user: { fullName: 'Dr. Fatima' },
    });
    prisma.visit.count.mockResolvedValue(0);
    prisma.careRequest.findUnique.mockResolvedValue({
      id: 'req-1',
      customerId: 'cust-1',
      specialty: Specialty.DOCTOR,
      offeredRate: 60000,
      lat: 31.5204,
      lng: 74.3587,
      city: 'Lahore',
      currentRadiusMeters: 5000,
      maxRadiusMeters: 50000,
      status: CareRequestStatus.OPEN,
      expiresAt: new Date(Date.now() + 240_000),
      createdAt: new Date(),
    });
    prisma.careOffer.findUnique.mockResolvedValue({
      id: 'off-pending',
      requestId: 'req-1',
      caregiverId: 'cg-1',
      offeredRate: 60000,
      status: CareOfferStatus.PENDING,
      expiresAt: new Date(Date.now() + 60_000),
      updatedAt: new Date(Date.now() - 20_000),
    });

    await expect(
      service.submitOffer(caregiverUser, 'req-1', { offeredRate: 60000 }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(notifications.notify).not.toHaveBeenCalled();
  });

  it('allows customer to decline an individual caregiver offer and notifies both parties via realtime', async () => {
    const { service, prisma, realtime } = makeService();
    prisma.careRequest.findFirst.mockResolvedValue({ id: 'req-1', status: CareRequestStatus.OPEN });
    prisma.careOffer.findFirst.mockResolvedValue({
      id: 'off-1',
      requestId: 'req-1',
      caregiverId: 'cg-1',
      status: CareOfferStatus.PENDING,
      caregiver: { userId: 'u-cg-1' },
    });
    prisma.careOffer.updateMany.mockResolvedValue({ count: 1 });

    const res = await service.declineOffer(customer, 'req-1', 'off-1');
    expect(res).toEqual({ ok: true });
    expect(prisma.careOffer.updateMany).toHaveBeenCalledWith({
      where: { id: 'off-1', requestId: 'req-1', status: CareOfferStatus.PENDING },
      data: { status: CareOfferStatus.REJECTED },
    });
    expect(realtime.emit).toHaveBeenCalledWith(
      { users: ['cust-1', 'u-cg-1'] },
      'care_offer.upsert',
      expect.objectContaining({ requestId: 'req-1', offerId: 'off-1', rejected: true }),
    );
  });
});
