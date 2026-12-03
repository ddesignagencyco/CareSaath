import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BookingExpiryService } from './booking-expiry.service.js';
import {
  createAuditMock,
  createConfigMock,
  createNotificationsMock,
  createPrismaMock,
  wireTransaction,
} from '../../test/test-helpers.js';

describe('BookingExpiryService', () => {
  let prisma: ReturnType<typeof createPrismaMock>;
  let audit: ReturnType<typeof createAuditMock>;
  let notifications: ReturnType<typeof createNotificationsMock>;
  let realtime: { entityUpdated: ReturnType<typeof vi.fn> };
  let config: ReturnType<typeof createConfigMock>;
  let caregivers: { recordStrike: ReturnType<typeof vi.fn> };
  let service: BookingExpiryService;

  beforeEach(() => {
    prisma = createPrismaMock();
    wireTransaction(prisma);
    audit = createAuditMock();
    notifications = createNotificationsMock();
    realtime = { entityUpdated: vi.fn() };
    config = createConfigMock({ 'caregiver.strikeOnExpiry': 1, 'visit.noShowGraceMinutes': 30 });
    caregivers = { recordStrike: vi.fn().mockResolvedValue(undefined) };
    prisma.booking.findMany.mockResolvedValue([]);
    prisma.visit.findMany.mockResolvedValue([]);
    service = new BookingExpiryService(
      prisma as never,
      audit as never,
      notifications as never,
      realtime as never,
      config as never,
      caregivers as never,
    );
  });

  it('does nothing when no booking expired and no confirmed visit is overdue', async () => {
    const result = await service.run();
    expect(result).toEqual({ expired: 0, noShows: 0 });
    expect(audit.log).not.toHaveBeenCalled();
    expect(notifications.notify).not.toHaveBeenCalled();
    expect(caregivers.recordStrike).not.toHaveBeenCalled();
  });

  it('auto-declines an expired booking, notifies the customer, and records an expiry strike when enabled', async () => {
    prisma.booking.findMany.mockResolvedValue([
      { id: 'b-1', customerId: 'cust-1', caregiverId: 'cg-1', caregiver: { userId: 'u-caregiver' } },
    ]);

    const result = await service.run();

    expect(result).toEqual({ expired: 1, noShows: 0 });
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'booking.expired', entityId: 'b-1' }),
    );
    expect(notifications.notify).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'cust-1', event: 'booking.declined' }),
    );
    expect(realtime.entityUpdated).toHaveBeenCalledWith(
      { users: ['cust-1', 'u-caregiver'] },
      expect.objectContaining({ type: 'booking', id: 'b-1', action: 'expired', status: 'DECLINED' }),
    );
    expect(caregivers.recordStrike).toHaveBeenCalledWith(
      'cg-1',
      'DECLINED',
      'b-1',
      expect.objectContaining({ note: expect.stringMatching(/expired/i) }),
    );
  });

  it('cancels overdue CONFIRMED visits past window end + grace, frees the customer, and records a NO_SHOW strike', async () => {
    const now = new Date('2026-12-03T12:00:00.000Z'); // 17:00 PKT
    prisma.visit.findMany.mockResolvedValue([
      {
        id: 'v-overdue',
        bookingId: 'b-noshow',
        scheduledDate: new Date('2026-12-03T00:00:00.000Z'),
        timeWindowEnd: '16:00', // ended 11:00Z -> 60m ago > 30m grace
        booking: {
          customerId: 'cust-2',
          caregiverId: 'cg-2',
          promoCodeId: null,
          caregiver: { userId: 'u-cg-2' },
        },
      },
      {
        id: 'v-grace',
        bookingId: 'b-ok',
        scheduledDate: new Date('2026-12-03T00:00:00.000Z'),
        timeWindowEnd: '16:45', // ended 11:45Z -> 15m ago <= 30m grace (should NOT fire)
        booking: {
          customerId: 'cust-3',
          caregiverId: 'cg-3',
          promoCodeId: null,
          caregiver: { userId: 'u-cg-3' },
        },
      },
    ]);
    prisma.visit.updateMany.mockResolvedValue({ count: 1 });
    prisma.visit.count.mockResolvedValue(0);

    const result = await service.run(now);

    expect(result).toEqual({ expired: 0, noShows: 1 });
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'visit.no_show', entityId: 'v-overdue' }),
    );
    expect(notifications.notify).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'cust-2', event: 'visit.no_show' }),
    );
    expect(caregivers.recordStrike).toHaveBeenCalledWith(
      'cg-2',
      'NO_SHOW',
      'b-noshow',
      expect.objectContaining({ note: expect.stringMatching(/no-show/i) }),
    );
    expect(caregivers.recordStrike).toHaveBeenCalledTimes(1);
  });
});
