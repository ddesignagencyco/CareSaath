import { describe, expect, it, vi, beforeEach } from 'vitest';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { BookingStatus } from '../generated/prisma/client.js';
import type { AuthUser } from '../common/decorators/current-user.decorator.js';
import { BookingsService } from './bookings.module.js';

const caregiverUser: AuthUser = { sub: 'u-caregiver', role: 'CAREGIVER', phone: '+923000000000' };

function makeService(overrides: Record<string, unknown> = {}) {
  const prisma = {
    caregiverProfile: {
      findUnique: vi.fn().mockResolvedValue({ id: 'cg-1' }),
      findFirst: vi.fn(),
    },
    patientProfile: { findFirst: vi.fn() },
    address: { findFirst: vi.fn() },
    booking: {
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      count: vi.fn().mockResolvedValue(0),
      findMany: vi.fn(),
    },
    visit: {
      updateMany: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn().mockResolvedValue([]),
      update: vi.fn(),
      create: vi.fn(),
      count: vi.fn().mockResolvedValue(0),
    },
    payment: { findFirst: vi.fn().mockResolvedValue(null) },
    promoCode: { updateMany: vi.fn() },
    visitStatusHistory: { create: vi.fn() },
    prescriptionDocument: { create: vi.fn(), findFirst: vi.fn() },
    $transaction: vi.fn(),
    ...overrides,
  };
  const audit = { log: vi.fn() };
  const notifications = { notify: vi.fn() };
  const promos = { quote: vi.fn(), redeem: vi.fn() };
  const storage = { validateUpload: vi.fn(), put: vi.fn(), presignedGet: vi.fn() };
  const config = { getNumber: vi.fn().mockResolvedValue(60) };
  const caregivers = { recordStrike: vi.fn().mockResolvedValue(undefined) };
  const service = new BookingsService(
    prisma as never,
    audit as never,
    notifications as never,
    promos as never,
    storage as never,
    config as never,
    caregivers as never,
  );
  return { service, prisma, audit, notifications, promos, storage, config, caregivers };
}

describe('BookingsService.accept', () => {
  beforeEach(() => vi.clearAllMocks());

  it('rejects when no caregiver profile exists', async () => {
    const { service, prisma } = makeService();
    prisma.caregiverProfile.findUnique.mockResolvedValue(null);
    await expect(service.accept(caregiverUser, 'b-1')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('rejects accepting a booking that is not REQUESTED', async () => {
    const { service, prisma } = makeService();
    prisma.booking.findFirst.mockResolvedValue({ id: 'b-1', status: BookingStatus.CONFIRMED });
    await expect(service.accept(caregiverUser, 'b-1')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('confirms the booking and its requested visits, then notifies the customer', async () => {
    const { service, prisma, notifications, audit } = makeService();
    prisma.booking.findFirst.mockResolvedValue({
      id: 'b-1',
      status: BookingStatus.REQUESTED,
      customerId: 'cust-1',
    });
    prisma.$transaction.mockImplementation(async (cb: (tx: unknown) => unknown) =>
      cb({ booking: { updateMany: vi.fn() }, visit: { updateMany: vi.fn() } }),
    );
    prisma.booking.findUnique.mockResolvedValue({
      id: 'b-1',
      status: BookingStatus.CONFIRMED,
      customerId: 'cust-1',
      caregiverId: 'cg-1',
      prescriptions: [],
    });

    const result = await service.accept(caregiverUser, 'b-1');

    expect(result).toMatchObject({ id: 'b-1', status: BookingStatus.CONFIRMED });
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'booking.accepted', entityId: 'b-1' }),
    );
    expect(notifications.notify).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'cust-1', event: 'booking.confirmed' }),
    );
  });

  it('rejects accepting when the caregiver already has an active visit elsewhere', async () => {
    const { service, prisma } = makeService();
    prisma.booking.findFirst.mockResolvedValue({ id: 'b-1', status: BookingStatus.REQUESTED });
    prisma.visit.findFirst.mockResolvedValue({ id: 'v-active' });
    await expect(service.accept(caregiverUser, 'b-1')).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('surfaces the count of prior completed visits with this caregiver', async () => {
    const { service, prisma } = makeService();
    prisma.booking.findFirst.mockResolvedValue({ id: 'b-1', status: BookingStatus.REQUESTED, customerId: 'cust-1' });
    prisma.$transaction.mockImplementation(async (cb: (tx: unknown) => unknown) =>
      cb({ booking: { updateMany: vi.fn() }, visit: { updateMany: vi.fn() } }),
    );
    prisma.booking.findUnique.mockResolvedValue({
      id: 'b-1',
      status: BookingStatus.CONFIRMED,
      customerId: 'cust-1',
      caregiverId: 'cg-1',
      prescriptions: [],
    });
    prisma.visit.count.mockResolvedValue(4);

    const result = await service.accept(caregiverUser, 'b-1');

    expect(result).toMatchObject({ priorVisitsWithCaregiver: 4 });
    expect(prisma.visit.count).toHaveBeenCalledWith({
      where: {
        status: 'COMPLETED',
        booking: { customerId: 'cust-1', caregiverId: 'cg-1', id: { not: 'b-1' } },
      },
    });
  });

  it('rejects accepting when another visit is CHECKED_OUT (pending note or payment)', async () => {
    const { service, prisma } = makeService();
    prisma.booking.findFirst.mockResolvedValue({ id: 'b-2', status: BookingStatus.REQUESTED });
    prisma.visit.findFirst.mockResolvedValue({ id: 'v-checked-out' });

    await expect(service.accept(caregiverUser, 'b-2')).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.visit.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: { in: expect.arrayContaining(['CHECKED_OUT']) },
        }),
      }),
    );
  });

  it('rejects accepting an overlapping confirmed slot while freeing back-to-back or completed slots', async () => {
    const { service, prisma } = makeService();
    prisma.booking.findFirst.mockResolvedValue({
      id: 'b-2',
      status: BookingStatus.REQUESTED,
      customerId: 'cust-1',
      startDate: new Date('2026-11-10T00:00:00.000Z'),
      endDate: new Date('2026-11-10T00:00:00.000Z'),
      timeWindowStart: '10:30',
      timeWindowEnd: '12:00',
    });
    prisma.visit.findMany.mockResolvedValue([{ id: 'v-1' }]);

    await expect(service.accept(caregiverUser, 'b-2')).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('allows back-to-back bookings with zero forced buffer gap', async () => {
    const { service, prisma } = makeService();
    prisma.booking.findFirst.mockResolvedValue({
      id: 'b-back2back',
      status: BookingStatus.REQUESTED,
      customerId: 'cust-1',
      startDate: new Date('2026-11-10T00:00:00.000Z'),
      endDate: new Date('2026-11-10T00:00:00.000Z'),
      timeWindowStart: '11:00',
      timeWindowEnd: '12:00',
    });
    prisma.visit.findFirst.mockResolvedValue(null);
    prisma.visit.findMany.mockResolvedValue([]);
    prisma.$transaction.mockImplementation(async (cb: (tx: unknown) => unknown) =>
      cb({ booking: { updateMany: vi.fn() }, visit: { updateMany: vi.fn() } }),
    );
    prisma.booking.findUnique.mockResolvedValue({
      id: 'b-back2back',
      status: BookingStatus.CONFIRMED,
      customerId: 'cust-1',
      caregiverId: 'cg-1',
      prescriptions: [],
    });

    await expect(service.accept(caregiverUser, 'b-back2back')).resolves.toMatchObject({
      id: 'b-back2back',
      status: BookingStatus.CONFIRMED,
    });
  });

  it('allows accepting a booking 3 days later when no slots overlap', async () => {
    const { service, prisma } = makeService();
    prisma.booking.findFirst.mockResolvedValue({
      id: 'b-day3',
      status: BookingStatus.REQUESTED,
      customerId: 'cust-1',
      startDate: new Date('2026-11-13T00:00:00.000Z'),
      endDate: new Date('2026-11-13T00:00:00.000Z'),
      timeWindowStart: '10:00',
      timeWindowEnd: '11:00',
    });
    prisma.visit.findFirst.mockResolvedValue(null);
    prisma.visit.findMany.mockResolvedValue([]);
    prisma.$transaction.mockImplementation(async (cb: (tx: unknown) => unknown) =>
      cb({ booking: { updateMany: vi.fn() }, visit: { updateMany: vi.fn() } }),
    );
    prisma.booking.findUnique.mockResolvedValue({
      id: 'b-day3',
      status: BookingStatus.CONFIRMED,
      customerId: 'cust-1',
      caregiverId: 'cg-1',
      prescriptions: [],
    });

    await expect(service.accept(caregiverUser, 'b-day3')).resolves.toMatchObject({
      id: 'b-day3',
      status: BookingStatus.CONFIRMED,
    });
  });
});

describe('BookingsService.decline', () => {
  beforeEach(() => vi.clearAllMocks());

  it('records a DECLINED strike on the caregiver', async () => {
    const { service, prisma, caregivers } = makeService();
    prisma.booking.findFirst.mockResolvedValue({ id: 'b-1', status: BookingStatus.REQUESTED, customerId: 'cust-1' });
    prisma.$transaction.mockImplementation(async (cb: (tx: unknown) => unknown) =>
      cb({ booking: { updateMany: vi.fn() }, visit: { updateMany: vi.fn() } }),
    );
    prisma.booking.findUnique.mockResolvedValue({
      id: 'b-1',
      status: BookingStatus.DECLINED,
      customerId: 'cust-1',
      caregiverId: 'cg-1',
      prescriptions: [],
    });

    await service.decline(caregiverUser, 'b-1', {});

    expect(caregivers.recordStrike).toHaveBeenCalledWith('cg-1', 'DECLINED', 'b-1');
  });
});

describe('BookingsService.accept pre-schedule urgent guard & cancelCaregiver', () => {
  beforeEach(() => vi.clearAllMocks());

  it('blocks accepting an immediate booking when a confirmed visit starts within the guard window', async () => {
    const { service, prisma, config } = makeService();
    config.getNumber.mockResolvedValue(45);
    prisma.booking.findFirst.mockResolvedValue({
      id: 'b-urgent',
      status: BookingStatus.REQUESTED,
      customerId: 'cust-1',
      isImmediate: true,
    });
    prisma.visit.findFirst.mockResolvedValue(null);
    prisma.visit.findMany.mockResolvedValue([{ id: 'v-soon' }]);

    await expect(service.accept(caregiverUser, 'b-urgent')).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('cancels a confirmed booking on caregiver emergency, notifies customer, and records a strike', async () => {
    const { service, prisma, notifications, caregivers, audit } = makeService();
    prisma.booking.findFirst.mockResolvedValue({
      id: 'b-conf',
      status: BookingStatus.CONFIRMED,
      customerId: 'cust-1',
      caregiverId: 'cg-1',
      promoCodeId: null,
      serviceType: 'DOCTOR',
      startDate: new Date('2026-12-03T00:00:00.000Z'),
      timeWindowStart: '16:00',
      timeWindowEnd: '17:00',
    });
    prisma.visit.findFirst.mockResolvedValue(null);
    prisma.$transaction.mockImplementation(async (cb: (tx: unknown) => unknown) =>
      cb({
        booking: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
        visit: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
        promoCode: { updateMany: vi.fn() },
      }),
    );
    prisma.booking.findUnique.mockResolvedValue({
      id: 'b-conf',
      status: BookingStatus.CANCELLED,
      customerId: 'cust-1',
      caregiverId: 'cg-1',
      prescriptions: [],
    });

    const res = await service.cancelCaregiver(caregiverUser, 'b-conf', { reason: 'Family emergency' });

    expect(res).toMatchObject({ id: 'b-conf', status: BookingStatus.CANCELLED });
    expect(notifications.notify).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'cust-1', event: 'booking.cancelled' }),
    );
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'booking.cancelled_by_caregiver', entityId: 'b-conf' }),
    );
    expect(caregivers.recordStrike).toHaveBeenCalledWith(
      'cg-1',
      'DECLINED',
      'b-conf',
      expect.objectContaining({ note: expect.stringMatching(/Family emergency/) }),
    );
  });

  it('blocks caregiver cancellation once a visit is active or completed', async () => {
    const { service, prisma } = makeService();
    prisma.booking.findFirst.mockResolvedValue({
      id: 'b-active',
      status: BookingStatus.CONFIRMED,
      customerId: 'cust-1',
      caregiverId: 'cg-1',
    });
    prisma.visit.findFirst.mockResolvedValue({ id: 'v-live' });

    await expect(
      service.cancelCaregiver(caregiverUser, 'b-active', { reason: 'Late' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe('BookingsService.createCustomerBooking', () => {
  beforeEach(() => vi.clearAllMocks());

  const customer: AuthUser = { sub: 'cust-1', role: 'CUSTOMER', phone: '+923000000001' };
  const baseDto = {
    patientId: 'pat-1',
    caregiverId: 'cg-1',
    addressId: 'addr-1',
    startDate: '2026-11-01',
    endDate: '2026-11-01',
    timeWindowStart: '09:00',
    timeWindowEnd: '11:00',
  };

  function setHappyPath(prisma: ReturnType<typeof makeService>['prisma'], caregiverExtra: Record<string, unknown> = {}) {
    prisma.patientProfile.findFirst.mockResolvedValue({ id: 'pat-1' });
    prisma.address.findFirst.mockResolvedValue({ id: 'addr-1', latitude: 31.5204, longitude: 74.3587 });
    prisma.caregiverProfile.findFirst.mockResolvedValue({
      id: 'cg-1',
      userId: 'u-caregiver',
      specialty: 'NURSING',
      ratePerVisit: 50000,
      currentLat: null,
      currentLng: null,
      ...caregiverExtra,
    });
    prisma.visit.count.mockResolvedValue(0);
    prisma.booking.findUnique.mockResolvedValue({
      id: 'b-1',
      customerId: 'cust-1',
      caregiverId: 'cg-1',
      prescriptions: [],
    });
    prisma.$transaction.mockImplementation(async (cb: (tx: unknown) => unknown) =>
      cb({
        booking: { create: vi.fn().mockResolvedValue({ id: 'b-1' }) },
        visit: { createMany: vi.fn() },
      }),
    );
  }

  it('uses the standard respond window for a normal booking', async () => {
    const { service, prisma, config } = makeService();
    setHappyPath(prisma);
    config.getNumber.mockImplementation((key: string) =>
      Promise.resolve(key === 'booking.respondWindowMinutes' ? 60 : 10),
    );

    await service.createCustomerBooking(customer, baseDto);

    expect(config.getNumber).toHaveBeenCalledWith('booking.respondWindowMinutes');
    expect(config.getNumber).not.toHaveBeenCalledWith('booking.immediateMaxDistanceMeters');
  });

  it('rejects an immediate booking when the caregiver has no live location', async () => {
    const { service, prisma } = makeService();
    setHappyPath(prisma);
    await expect(
      service.createCustomerBooking(customer, { ...baseDto, isImmediate: true }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects an immediate booking when the caregiver is too far away', async () => {
    const { service, prisma, config } = makeService();
    // ~11km north of the visit address: well past any sane immediate radius.
    setHappyPath(prisma, { currentLat: 31.62, currentLng: 74.3587 });
    config.getNumber.mockImplementation((key: string) =>
      Promise.resolve(key === 'booking.immediateMaxDistanceMeters' ? 5000 : 10),
    );
    await expect(
      service.createCustomerBooking(customer, { ...baseDto, isImmediate: true }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('accepts an immediate booking from a nearby caregiver, using the shorter window', async () => {
    const { service, prisma, config } = makeService();
    setHappyPath(prisma, { currentLat: 31.5204, currentLng: 74.3587 });
    config.getNumber.mockImplementation((key: string) =>
      Promise.resolve(
        key === 'booking.immediateRespondWindowMinutes' ? 10 : key === 'booking.immediateMaxDistanceMeters' ? 5000 : 60,
      ),
    );

    await service.createCustomerBooking(customer, { ...baseDto, isImmediate: true });

    expect(config.getNumber).toHaveBeenCalledWith('booking.immediateRespondWindowMinutes');
  });

  it('rejects a booking when the caregiver does not serve the customer address city', async () => {
    const { service, prisma } = makeService();
    setHappyPath(prisma, { serviceArea: { cities: ['Karachi'] } });
    prisma.address.findFirst.mockResolvedValue({
      id: 'addr-1',
      city: 'Lahore',
      latitude: 31.5204,
      longitude: 74.3587,
    });
    await expect(service.createCustomerBooking(customer, baseDto)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('allows a booking anywhere inside a caregiver registered service city', async () => {
    const { service, prisma, config } = makeService();
    setHappyPath(prisma, { serviceArea: { cities: ['Lahore'] } });
    config.getNumber.mockResolvedValue(60);
    prisma.address.findFirst.mockResolvedValue({
      id: 'addr-1',
      city: 'Lahore',
      latitude: 31.65,
      longitude: 74.45,
    });
    await expect(service.createCustomerBooking(customer, baseDto)).resolves.toBeDefined();
  });

  it('rejects an offeredRate below the caregiver minRatePerVisit', async () => {
    const { service, prisma } = makeService();
    setHappyPath(prisma, { ratePerVisit: 300000, minRatePerVisit: 250000, maxRatePerVisit: 400000 });
    await expect(
      service.createCustomerBooking(customer, { ...baseDto, offeredRate: 200000 }),
    ).rejects.toThrow(/minimum fee/i);
  });

  it('rejects an offeredRate above the caregiver maxRatePerVisit', async () => {
    const { service, prisma } = makeService();
    setHappyPath(prisma, { ratePerVisit: 300000, minRatePerVisit: 250000, maxRatePerVisit: 400000 });
    await expect(
      service.createCustomerBooking(customer, { ...baseDto, offeredRate: 450000 }),
    ).rejects.toThrow(/maximum fee/i);
  });

  it('saves valid offeredRate as rateSnapshot for single and recurring bookings', async () => {
    const { service, prisma, config } = makeService();
    setHappyPath(prisma, { ratePerVisit: 300000, minRatePerVisit: 250000, maxRatePerVisit: 400000 });
    config.getNumber.mockResolvedValue(60);
    let savedData: Record<string, unknown> | undefined;
    prisma.$transaction.mockImplementation(async (cb: (tx: unknown) => unknown) =>
      cb({
        booking: {
          create: vi.fn((args: { data: Record<string, unknown> }) => {
            savedData = args.data;
            return Promise.resolve({ id: 'b-offer' });
          }),
        },
        visit: { createMany: vi.fn() },
      }),
    );

    await service.createCustomerBooking(customer, {
      ...baseDto,
      type: 'RECURRING' as never,
      startDate: '2026-11-02',
      endDate: '2026-11-09',
      weekdays: [1, 3, 5],
      offeredRate: 260000,
    });
    expect(savedData?.rateSnapshot).toBe(260000);
  });

  it('rejects an immediate recurring booking before touching the database', async () => {
    const { service, prisma } = makeService();
    await expect(
      service.createCustomerBooking(customer, {
        ...baseDto,
        type: 'RECURRING' as never,
        weekdays: [1, 3],
        isImmediate: true,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.patientProfile.findFirst).not.toHaveBeenCalled();
  });

  it('blocks creating a second booking when another scheduled/pending booking exists without replaceExistingBookingId', async () => {
    const { service, prisma } = makeService();
    setHappyPath(prisma);
    prisma.booking.findFirst.mockResolvedValue({
      id: 'b-existing',
      status: BookingStatus.CONFIRMED,
      type: 'SINGLE',
      serviceType: 'DOCTOR',
      startDate: new Date('2026-11-04T00:00:00.000Z'),
      endDate: new Date('2026-11-04T00:00:00.000Z'),
      timeWindowStart: '10:00',
      timeWindowEnd: '11:00',
      isImmediate: false,
      promoCodeId: null,
      caregiverId: 'cg-other',
      caregiver: { userId: 'u-other', user: { fullName: 'Dr. Other' } },
      patient: { name: 'Pat' },
      visits: [{ id: 'v-old', status: 'CONFIRMED' }],
    });

    await expect(
      service.createCustomerBooking(customer, baseDto),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'REPLACEABLE_BOOKING_EXISTS' }),
    });
  });

  it('atomically cancels the existing scheduled booking when replaceExistingBookingId matches', async () => {
    const { service, prisma, notifications, audit } = makeService();
    setHappyPath(prisma);
    const existing = {
      id: 'b-existing',
      status: BookingStatus.CONFIRMED,
      type: 'SINGLE',
      serviceType: 'DOCTOR',
      startDate: new Date('2026-11-04T00:00:00.000Z'),
      endDate: new Date('2026-11-04T00:00:00.000Z'),
      timeWindowStart: '10:00',
      timeWindowEnd: '11:00',
      isImmediate: false,
      promoCodeId: null,
      caregiverId: 'cg-other',
      caregiver: { userId: 'u-other', user: { fullName: 'Dr. Other' } },
      patient: { name: 'Pat' },
      visits: [{ id: 'v-old', status: 'CONFIRMED' }],
    };
    prisma.booking.findFirst.mockResolvedValue(existing);
    const txBookingUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    const txVisitUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    const txBookingCreate = vi.fn().mockResolvedValue({ id: 'b-new' });
    prisma.$transaction.mockImplementation(async (cb: (tx: unknown) => unknown) =>
      cb({
        booking: { create: txBookingCreate, updateMany: txBookingUpdateMany },
        visit: { createMany: vi.fn(), updateMany: txVisitUpdateMany },
        promoCode: { updateMany: vi.fn() },
      }),
    );
    prisma.booking.findUnique.mockResolvedValue({
      id: 'b-new',
      customerId: 'cust-1',
      caregiverId: 'cg-1',
      prescriptions: [],
    });

    const created = await service.createCustomerBooking(customer, {
      ...baseDto,
      replaceExistingBookingId: 'b-existing',
    });

    expect(created).toMatchObject({ id: 'b-new' });
    expect(txBookingUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'b-existing', status: { in: [BookingStatus.REQUESTED, BookingStatus.CONFIRMED] } },
      }),
    );
    expect(txVisitUpdateMany).toHaveBeenCalled();
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'booking.replaced', entityId: 'b-existing' }),
    );
    expect(notifications.notify).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'u-other', event: 'booking.cancelled' }),
    );
  });

  it('hard-blocks new booking creation when customer has a live visit or pending checkout', async () => {
    const { service, prisma } = makeService();
    setHappyPath(prisma);
    prisma.visit.findFirst.mockResolvedValue({ id: 'v-live', bookingId: 'b-live', status: 'CHECKED_OUT' });

    await expect(
      service.createCustomerBooking(customer, baseDto),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'LIVE_VISIT_IN_PROGRESS' }),
    });
  });

  it('hard-blocks new booking creation when customer has an unpaid payment', async () => {
    const { service, prisma } = makeService();
    setHappyPath(prisma);
    prisma.payment.findFirst.mockResolvedValue({ visitId: 'v-unpaid' });

    await expect(
      service.createCustomerBooking(customer, baseDto),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'UNPAID_VISIT_PENDING' }),
    });
  });

  it('allows a SINGLE booking alongside an active RECURRING plan when dates/times do not overlap, and blocks overlapping slots', async () => {
    const { service, prisma } = makeService();
    setHappyPath(prisma);
    // Blocking non-recurring query returns null; regularPlan query returns active RECURRING plan; overlap returns null.
    prisma.booking.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: 'b-reg',
        serviceType: 'PHYSIOTHERAPY',
        startDate: new Date('2026-11-01T00:00:00.000Z'),
        endDate: new Date('2026-11-30T00:00:00.000Z'),
        timeWindowStart: '10:00',
        timeWindowEnd: '11:00',
        caregiver: { user: { fullName: 'Dr. Reg' } },
      });
    prisma.visit.findFirst.mockResolvedValue(null);

    const created = await service.createCustomerBooking(customer, baseDto);
    expect(created).toBeDefined();

    // Now simulate overlapping visit with active regular plan.
    prisma.booking.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    prisma.visit.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'v-reg-overlap' });

    await expect(service.createCustomerBooking(customer, baseDto)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'CUSTOMER_SCHEDULE_OVERLAP' }),
    });
  });

  it('blocks cancelling once the caregiver is EN_ROUTE or visit has started', async () => {
    const { service, prisma } = makeService();
    prisma.booking.findFirst.mockResolvedValue({
      id: 'b-1',
      customerId: 'cust-1',
      status: BookingStatus.CONFIRMED,
    });
    prisma.visit.findFirst.mockResolvedValue({ id: 'v-1' });

    await expect(
      service.cancelCustomer({ sub: 'cust-1', role: 'CUSTOMER', phone: '+92300' }, 'b-1', {}),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('blocks customer cancellation after reaching 24h cancel limit', async () => {
    const { service, prisma } = makeService();
    prisma.booking.findFirst.mockResolvedValue({
      id: 'b-1',
      customerId: 'cust-1',
      status: BookingStatus.REQUESTED,
    });
    prisma.visit.findFirst.mockResolvedValue(null);
    prisma.booking.count.mockResolvedValue(3);

    await expect(
      service.cancelCustomer({ sub: 'cust-1', role: 'CUSTOMER', phone: '+92300' }, 'b-1', {}),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('BookingsService.reschedule', () => {
  beforeEach(() => vi.clearAllMocks());

  it('cancels the original visit and creates a linked replacement', async () => {
    const { service, prisma, notifications } = makeService();
    prisma.booking.findFirst.mockResolvedValue({
      id: 'b-1',
      status: BookingStatus.CONFIRMED,
      customerId: 'cust-1',
      caregiver: { id: 'cg-1', userId: 'u-caregiver' },
    });
    prisma.visit.findFirst.mockResolvedValue({ id: 'v-1', status: 'CONFIRMED' });
    prisma.$transaction.mockImplementation(async (cb: (tx: unknown) => unknown) =>
      cb({
        visit: {
          update: vi.fn().mockResolvedValue({ id: 'v-1', status: 'CANCELLED' }),
          create: vi.fn().mockResolvedValue({ id: 'v-2', status: 'CONFIRMED', rescheduledFromId: 'v-1' }),
        },
        visitStatusHistory: { create: vi.fn() },
      }),
    );

    const result = await service.rescheduleCustomer(caregiverUser, 'b-1', {
      visitId: 'v-1',
      newDate: '2026-03-01',
      timeWindowStart: '09:00',
      timeWindowEnd: '11:00',
    });

    expect(result).toMatchObject({ id: 'v-2', rescheduledFromId: 'v-1' });
    expect(notifications.notify).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'visit.rescheduled' }),
    );
  });

  it('rejects rescheduling an in-progress visit', async () => {
    const { service, prisma } = makeService();
    prisma.booking.findFirst.mockResolvedValue({
      id: 'b-1',
      status: BookingStatus.CONFIRMED,
      customerId: 'cust-1',
      caregiver: { id: 'cg-1', userId: 'u-caregiver' },
    });
    prisma.visit.findFirst.mockResolvedValue({ id: 'v-1', status: 'IN_PROGRESS' });
    await expect(
      service.rescheduleCustomer(caregiverUser, 'b-1', {
        visitId: 'v-1',
        newDate: '2026-03-01',
        timeWindowStart: '09:00',
        timeWindowEnd: '11:00',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('blocks rescheduling once the per-booking reschedule limit is reached', async () => {
    const { service, prisma } = makeService();
    prisma.booking.findFirst.mockResolvedValue({
      id: 'b-1',
      status: BookingStatus.CONFIRMED,
      customerId: 'cust-1',
      caregiver: { id: 'cg-1', userId: 'u-caregiver' },
    });
    prisma.visit.findFirst.mockResolvedValue({ id: 'v-1', status: 'CONFIRMED' });
    prisma.visit.count.mockResolvedValue(3);

    await expect(
      service.rescheduleCustomer(caregiverUser, 'b-1', {
        visitId: 'v-1',
        newDate: '2026-03-01',
        timeWindowStart: '09:00',
        timeWindowEnd: '11:00',
      }),
    ).rejects.toThrow(/Reschedule limit reached/);
  });
});

describe('Caregiver & customer anti-spam / double-booking concurrency hardening', () => {
  beforeEach(() => vi.clearAllMocks());

  const customer: AuthUser = { sub: 'cust-1', role: 'CUSTOMER', phone: '+923000000001' };

  it('re-checks overlapping confirmed slots inside the accept transaction lock', async () => {
    const { service, prisma } = makeService();
    prisma.booking.findFirst.mockResolvedValue({
      id: 'b-race',
      status: BookingStatus.REQUESTED,
      customerId: 'cust-1',
      startDate: new Date('2026-12-04T00:00:00.000Z'),
      endDate: new Date('2026-12-04T00:00:00.000Z'),
      timeWindowStart: '10:00',
      timeWindowEnd: '11:00',
    });
    prisma.visit.findFirst.mockResolvedValue(null);
    prisma.visit.findMany.mockResolvedValue([]);
    prisma.$transaction.mockImplementation(async (cb: (tx: unknown) => unknown) =>
      cb({
        $executeRaw: vi.fn().mockResolvedValue(0),
        visit: {
          findFirst: vi.fn().mockResolvedValue(null),
          findMany: vi.fn().mockResolvedValue([{ id: 'v-concurrent-winner' }]),
          updateMany: vi.fn(),
        },
        booking: { updateMany: vi.fn() },
      }),
    );

    await expect(service.accept(caregiverUser, 'b-race')).rejects.toBeInstanceOf(ConflictException);
  });

  it('rejects customer booking creation when caregiver already has a confirmed visit on that slot', async () => {
    const { service, prisma } = makeService();
    prisma.patientProfile.findFirst.mockResolvedValue({ id: 'pat-1' });
    prisma.address.findFirst.mockResolvedValue({
      id: 'addr-1',
      city: 'Lahore',
      latitude: 31.5204,
      longitude: 74.3587,
    });
    prisma.caregiverProfile.findFirst.mockResolvedValue({
      id: 'cg-1',
      userId: 'u-cg',
      specialty: 'DOCTOR',
      ratePerVisit: 3000,
    });
    prisma.visit.findMany.mockResolvedValue([{ id: 'v-existing-confirmed' }]);

    await expect(
      service.createCustomerBooking(customer, {
        patientId: 'pat-1',
        caregiverId: 'cg-1',
        addressId: 'addr-1',
        startDate: '2026-12-10',
        endDate: '2026-12-10',
        timeWindowStart: '10:00',
        timeWindowEnd: '11:00',
      }),
    ).rejects.toThrow(/already has another confirmed visit overlapping/i);
  });

  it('blocks immediate customer booking when caregiver is currently on an active visit', async () => {
    const { service, prisma } = makeService();
    prisma.patientProfile.findFirst.mockResolvedValue({ id: 'pat-1' });
    prisma.address.findFirst.mockResolvedValue({
      id: 'addr-1',
      city: 'Lahore',
      latitude: 31.5204,
      longitude: 74.3587,
    });
    prisma.caregiverProfile.findFirst.mockResolvedValue({
      id: 'cg-1',
      userId: 'u-cg',
      specialty: 'DOCTOR',
      ratePerVisit: 3000,
      currentLat: 31.5204,
      currentLng: 74.3587,
    });
    prisma.visit.findFirst.mockResolvedValue({ id: 'v-on-visit' });

    await expect(
      service.createCustomerBooking(customer, {
        patientId: 'pat-1',
        caregiverId: 'cg-1',
        addressId: 'addr-1',
        startDate: '2026-12-10',
        endDate: '2026-12-10',
        timeWindowStart: '10:00',
        timeWindowEnd: '11:00',
        isImmediate: true,
      }),
    ).rejects.toThrow(/currently on an active visit/i);
  });

  it('blocks direct customer booking from Find Care while caregiver is on an active visit', async () => {
    const { service, prisma } = makeService();
    prisma.$transaction.mockImplementation(async (cb: (tx: unknown) => unknown) =>
      cb({
        booking: prisma.booking,
        visit: prisma.visit,
        payment: prisma.payment,
        promoCode: prisma.promoCode,
        careRequest: { findFirst: vi.fn().mockResolvedValue(null) },
      }),
    );
    prisma.patientProfile.findFirst.mockResolvedValue({ id: 'pat-1' });
    prisma.address.findFirst.mockResolvedValue({
      id: 'addr-1',
      city: 'Lahore',
      latitude: 31.5204,
      longitude: 74.3587,
    });
    prisma.caregiverProfile.findFirst.mockResolvedValue({
      id: 'cg-1',
      userId: 'u-cg',
      specialty: 'DOCTOR',
      ratePerVisit: 3000,
    });
    prisma.visit.findMany.mockResolvedValue([]);
    prisma.booking.findFirst.mockResolvedValue(null);
    prisma.booking.count.mockResolvedValue(0);
    // loadCustomerBlockingState calls visit.findFirst twice (liveVisit, overlappingCustomerVisit) -> null; then cgActive returns v-cg-busy!
    prisma.visit.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'v-cg-busy' });

    await expect(
      service.createCustomerBooking(customer, {
        patientId: 'pat-1',
        caregiverId: 'cg-1',
        addressId: 'addr-1',
        startDate: '2026-12-10',
        endDate: '2026-12-10',
        timeWindowStart: '10:00',
        timeWindowEnd: '11:00',
      }),
    ).rejects.toThrow(/currently on an active visit/i);
  });

  it('enforces a cooldown before re-booking the exact same caregiver after cancelling them', async () => {
    const { service, prisma } = makeService();
    prisma.patientProfile.findFirst.mockResolvedValue({ id: 'pat-1' });
    prisma.address.findFirst.mockResolvedValue({
      id: 'addr-1',
      city: 'Lahore',
      latitude: 31.5204,
      longitude: 74.3587,
    });
    prisma.caregiverProfile.findFirst.mockResolvedValue({
      id: 'cg-1',
      userId: 'u-cg',
      specialty: 'DOCTOR',
      ratePerVisit: 3000,
    });
    prisma.visit.findFirst.mockResolvedValue(null);
    prisma.visit.findMany.mockResolvedValue([]);
    prisma.booking.findFirst.mockResolvedValue(null);
    prisma.booking.count.mockResolvedValue(1);
    prisma.$transaction.mockImplementation(async (cb: (tx: unknown) => unknown) =>
      cb({
        booking: { create: vi.fn(), count: vi.fn().mockResolvedValue(1), findFirst: vi.fn().mockResolvedValue(null) },
        visit: { findFirst: vi.fn().mockResolvedValue(null), createMany: vi.fn() },
      }),
    );

    await expect(
      service.createCustomerBooking(customer, {
        patientId: 'pat-1',
        caregiverId: 'cg-1',
        addressId: 'addr-1',
        startDate: '2026-12-10',
        endDate: '2026-12-10',
        timeWindowStart: '10:00',
        timeWindowEnd: '11:00',
      }),
    ).rejects.toThrow(/Wait 30 minutes|30 minutes/i);
  });

  it('blocks cancelling a confirmed booking inside booking.cancelNoticeMinutes', async () => {
    const { service, prisma, config } = makeService();
    config.getNumber.mockResolvedValue(60);
    const soon = new Date(Date.now() + 20 * 60_000); // 20 min from now
    const pkt = new Date(soon.getTime() + 5 * 60 * 60_000);
    const pktEnd = new Date(pkt.getTime() + 60 * 60_000);
    prisma.booking.findFirst.mockResolvedValue({
      id: 'b-soon',
      customerId: 'cust-1',
      status: BookingStatus.CONFIRMED,
    });
    prisma.visit.findFirst
      .mockResolvedValueOnce(null) // activeVisit
      .mockResolvedValueOnce({
        scheduledDate: new Date(`${pkt.toISOString().slice(0, 10)}T00:00:00.000Z`),
        timeWindowStart: pkt.toISOString().slice(11, 16),
        timeWindowEnd: pktEnd.toISOString().slice(11, 16),
      });

    await expect(
      service.cancelCustomer(customer, 'b-soon', { reason: 'Too soon' }),
    ).rejects.toThrow(/notice window/i);
  });
});

describe('BookingsService.uploadPrescription', () => {
  beforeEach(() => vi.clearAllMocks());

  it('stores the file and records the document (FR-C5)', async () => {
    const { service, prisma, storage } = makeService();
    prisma.booking.findFirst.mockResolvedValue({
      id: 'b-1',
      status: BookingStatus.CONFIRMED,
      caregiver: { userId: 'u-caregiver' },
    });
    storage.put.mockResolvedValue({ fileKey: 'bookings/b-1/prescriptions/x.pdf', mimeType: 'application/pdf', sizeBytes: 12 });
    prisma.prescriptionDocument.create.mockResolvedValue({
      id: 'doc-1',
      bookingId: 'b-1',
      mimeType: 'application/pdf',
      sizeBytes: 12,
      createdAt: new Date(),
    });

    const result = await service.uploadPrescription(caregiverUser, 'b-1', {
      originalname: 'rx.pdf',
      mimetype: 'application/pdf',
      buffer: Buffer.from('%PDF'),
    });

    expect(result).toMatchObject({ id: 'doc-1', bookingId: 'b-1' });
    expect(storage.validateUpload).toHaveBeenCalledWith('application/pdf', 4);
  });

  it('rejects uploads on a cancelled booking', async () => {
    const { service, prisma } = makeService();
    prisma.booking.findFirst.mockResolvedValue({
      id: 'b-1',
      status: BookingStatus.CANCELLED,
      caregiver: { userId: 'u-caregiver' },
    });
    await expect(
      service.uploadPrescription(caregiverUser, 'b-1', {
        originalname: 'rx.pdf',
        mimetype: 'application/pdf',
        buffer: Buffer.from('%PDF'),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
