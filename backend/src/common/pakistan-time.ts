import { Prisma, VisitStatus } from '../generated/prisma/client.js';

const PKT_OFFSET_MS = 5 * 60 * 60 * 1000;

/** Calendar date in Pakistan (UTC+5) normalized to UTC midnight. */
export function todayInPakistan(now = new Date()): Date {
  const pkt = new Date(now.getTime() + PKT_OFFSET_MS);
  return new Date(`${pkt.toISOString().slice(0, 10)}T00:00:00.000Z`);
}

/** Current Pakistan (UTC+5) calendar date (UTC-midnight Date) and HH:mm clock string. */
export function pakistanDateAndHhmm(now = new Date()): { date: Date; hhmm: string } {
  const pkt = new Date(now.getTime() + PKT_OFFSET_MS);
  const iso = pkt.toISOString();
  return {
    date: new Date(`${iso.slice(0, 10)}T00:00:00.000Z`),
    hhmm: iso.slice(11, 16),
  };
}

/** Combine a visit's scheduled date and HH:mm time (Pakistan UTC+5) into one UTC instant. */
export function scheduledVisitInstant(scheduledDate: Date, hhmm: string): Date {
  const [hours, minutes] = hhmm.split(':').map(Number);
  const ymd = scheduledDate.toISOString().slice(0, 10);
  const instant = new Date(`${ymd}T00:00:00.000Z`);
  instant.setUTCHours(hours - 5, minutes, 0, 0);
  return instant;
}

/**
 * Prisma `VisitWhereInput` matching a still-CONFIRMED scheduled visit that either is
 * currently inside its window or begins within `lockMinutes` from `now`. Returns
 * `null` when `lockMinutes <= 0` (guard disabled by admin config).
 */
export function imminentConfirmedVisitWhere(
  now: Date,
  lockMinutes: number,
): Prisma.VisitWhereInput | null {
  if (!Number.isFinite(lockMinutes) || lockMinutes <= 0) {
    return null;
  }
  const nowPkt = pakistanDateAndHhmm(now);
  const cutoffPkt = pakistanDateAndHhmm(new Date(now.getTime() + lockMinutes * 60_000));

  if (nowPkt.date.getTime() === cutoffPkt.date.getTime()) {
    return {
      status: VisitStatus.CONFIRMED,
      scheduledDate: nowPkt.date,
      timeWindowStart: { lte: cutoffPkt.hhmm },
      timeWindowEnd: { gt: nowPkt.hhmm },
    };
  }

  return {
    status: VisitStatus.CONFIRMED,
    OR: [
      { scheduledDate: nowPkt.date, timeWindowEnd: { gt: nowPkt.hhmm } },
      { scheduledDate: cutoffPkt.date, timeWindowStart: { lte: cutoffPkt.hhmm } },
    ],
  };
}
