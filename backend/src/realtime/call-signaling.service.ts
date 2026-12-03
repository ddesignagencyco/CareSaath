import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { BookingStatus, VisitStatus } from '../generated/prisma/client.js';
import { PrismaService } from '../common/prisma/prisma.service.js';

/** Calls are allowed ONLY after confirmation and before the visit finishes or closes. */
const CALLABLE_VISIT_STATUSES: VisitStatus[] = [
  VisitStatus.CONFIRMED,
  VisitStatus.EN_ROUTE,
  VisitStatus.CHECKED_IN,
  VisitStatus.IN_PROGRESS,
  VisitStatus.CHECKED_OUT,
];

/**
 * Persistence + authorization for in-app calls. The backend never touches
 * media: audio/video is peer-to-peer WebRTC between the two apps; this is
 * only the signaling authorization + an audit trail (CallLog) of who called
 * whom, when, and for how long.
 */
@Injectable()
export class CallSignalingService {
  constructor(private readonly prisma: PrismaService) {}

  /** The two users must share an active confirmed (not requested, completed, or closed) visit to call. */
  private async assertSharedActiveVisit(
    visitId: string,
    userId: string,
    otherUserId: string,
  ): Promise<void> {
    const visit = await this.prisma.visit.findFirst({
      where: {
        id: visitId,
        status: { in: CALLABLE_VISIT_STATUSES },
        booking: {
          status: BookingStatus.CONFIRMED,
          OR: [
            { customerId: userId, caregiver: { userId: otherUserId } },
            { customerId: otherUserId, caregiver: { userId: userId } },
          ],
        },
      },
      select: { id: true },
    });
    if (!visit) {
      throw new BadRequestException('No confirmed active visit shared with that user');
    }
  }

  /**
   * Resolves the visit's other participant, so a caller who doesn't know the
   * other side's internal user id (the customer never learns the caregiver's
   * userId from any public shape) can still start a call with just the
   * visitId. The caregiver already has `booking.customerId` and can keep
   * passing an explicit calleeId; this is for the direction that couldn't.
   */
  async resolveCallee(visitId: string, callerId: string): Promise<string> {
    const visit = await this.prisma.visit.findFirst({
      where: {
        id: visitId,
        status: { in: CALLABLE_VISIT_STATUSES },
        booking: {
          status: BookingStatus.CONFIRMED,
          OR: [{ customerId: callerId }, { caregiver: { userId: callerId } }],
        },
      },
      select: {
        booking: { select: { customerId: true, caregiver: { select: { userId: true } } } },
      },
    });
    if (!visit) {
      throw new BadRequestException('No confirmed active visit to call on');
    }
    return visit.booking.customerId === callerId
      ? visit.booking.caregiver.userId
      : visit.booking.customerId;
  }

  async startCall(visitId: string, callerId: string, calleeId: string) {
    await this.assertSharedActiveVisit(visitId, callerId, calleeId);
    return this.prisma.callLog.create({
      data: { visitId, callerId, calleeId, status: 'INITIATED' },
    });
  }

  /** The call row, for routing a signaling message to the other participant. */
  async loadForRouting(callId: string, userId: string) {
    const call = await this.prisma.callLog.findUnique({ where: { id: callId } });
    if (!call || (call.callerId !== userId && call.calleeId !== userId)) {
      throw new NotFoundException('Call not found');
    }
    return call;
  }

  private readonly connectedAtMap = new Map<string, number>();

  async markConnected(callId: string): Promise<void> {
    this.connectedAtMap.set(callId, Date.now());
    await this.prisma.callLog.updateMany({
      where: { id: callId, status: 'INITIATED' },
      data: { status: 'CONNECTED' },
    });
  }

  async markEnded(callId: string): Promise<void> {
    const call = await this.prisma.callLog.findUnique({ where: { id: callId } });
    if (!call) return;
    const connectedAt = this.connectedAtMap.get(callId);
    this.connectedAtMap.delete(callId);
    const startMs = connectedAt ?? call.startedAt.getTime();
    const durationSec = Math.max(0, Math.round((Date.now() - startMs) / 1000));
    await this.prisma.callLog.updateMany({
      where: { id: callId, status: { in: ['INITIATED', 'CONNECTED'] } },
      data: { status: 'ENDED', endedAt: new Date(), durationSec },
    });
  }

  async markMissed(callId: string): Promise<void> {
    this.connectedAtMap.delete(callId);
    await this.prisma.callLog.updateMany({
      where: { id: callId, status: 'INITIATED' },
      data: { status: 'MISSED', endedAt: new Date() },
    });
  }

  async markRejected(callId: string): Promise<void> {
    this.connectedAtMap.delete(callId);
    await this.prisma.callLog.updateMany({
      where: { id: callId, status: 'INITIATED' },
      data: { status: 'REJECTED', endedAt: new Date() },
    });
  }
}
