import type { NotificationPayload } from "@carina/shared";

/** Payloads de exemplo dos quatro tipos (usados pelos specs dos canais). */
export const alertPayload: NotificationPayload = {
  eventId: "11111111-1111-4111-8111-111111111111",
  type: "monitor.alert",
  occurredAt: "2026-11-27T13:00:00.000Z",
  clientExternalId: "cli-42",
  data: {
    alert: {
      id: "22222222-2222-4222-8222-222222222222",
      assetCode: "PETR4",
      direction: "down",
      changePct: "-5.31",
      price: "31.20",
      tradingDay: "2026-11-27",
      createdAt: "2026-11-27T12:59:00.000Z",
    },
  },
};

export const aopPayload: NotificationPayload = {
  eventId: "33333333-3333-4333-8333-333333333333",
  type: "aop.finished",
  occurredAt: "2026-11-27T14:00:00.000Z",
  clientExternalId: null,
  data: {
    aopId: "44444444-4444-4444-8444-444444444444",
    fireAt: "2026-11-27T13:55:00.000Z",
    trigger: "schedule",
    ok: 7,
    failed: 2,
    skipped: 1,
  },
};

export const actionPayload: NotificationPayload = {
  eventId: "55555555-5555-4555-8555-555555555555",
  type: "action.executed",
  occurredAt: "2026-11-27T15:00:00.000Z",
  clientExternalId: "cli-7",
  data: { action: "rebalancear" },
};

export const pingPayload: NotificationPayload = {
  eventId: "66666666-6666-4666-8666-666666666666",
  type: "ping",
  occurredAt: "2026-11-27T16:00:00.000Z",
  clientExternalId: null,
  data: {},
};

export const allPayloads = [alertPayload, aopPayload, actionPayload, pingPayload];
