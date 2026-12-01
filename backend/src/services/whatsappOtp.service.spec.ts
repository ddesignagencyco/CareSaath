import { describe, expect, it } from 'vitest';
import { DisconnectReason } from 'baileys';
import { computeWhatsAppReconnectDelayMs } from './whatsappOtp.service.js';

describe('computeWhatsAppReconnectDelayMs', () => {
  it('reconnects quickly once when Baileys requests a post-QR restart (515)', () => {
    expect(computeWhatsAppReconnectDelayMs(DisconnectReason.restartRequired, 0, 0)).toBe(1500);
    expect(computeWhatsAppReconnectDelayMs(DisconnectReason.restartRequired, 1, 0)).toBe(6000);
  });

  it('uses slower exponential backoff for 405 rejections and caps at 5 minutes', () => {
    expect(computeWhatsAppReconnectDelayMs(405, 0, 0)).toBe(15_000);
    expect(computeWhatsAppReconnectDelayMs(405, 1, 0)).toBe(30_000);
    expect(computeWhatsAppReconnectDelayMs(405, 2, 0)).toBe(60_000);
    expect(computeWhatsAppReconnectDelayMs(405, 3, 0)).toBe(120_000);
    expect(computeWhatsAppReconnectDelayMs(405, 4, 0)).toBe(240_000);
    expect(computeWhatsAppReconnectDelayMs(405, 5, 0)).toBe(300_000);
    expect(computeWhatsAppReconnectDelayMs(405, 20, 0)).toBe(300_000);
  });

  it('backs off 503 and unknown disconnects smoothly with bounded jitter', () => {
    expect(computeWhatsAppReconnectDelayMs(DisconnectReason.unavailableService, 0, 0)).toBe(3000);
    expect(computeWhatsAppReconnectDelayMs(DisconnectReason.unavailableService, 1, 0)).toBe(6000);
    expect(computeWhatsAppReconnectDelayMs(undefined, 0, 1)).toBe(3450);
  });

  it('waits 30s+ on connectionReplaced (440) to avoid overlapping deploy fights', () => {
    expect(computeWhatsAppReconnectDelayMs(DisconnectReason.connectionReplaced, 0, 0)).toBe(30_000);
  });
});
