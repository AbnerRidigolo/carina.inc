import type { NotificationPayload } from "@carina/shared";
import type { ChannelTarget, NotificationChannel, SendResult } from "./channel.js";

/** Coletor de `NOTIFY_MODE=mock`: não envia nada, só guarda o que receberia (testes e dev). */
export class MockChannel implements NotificationChannel {
  readonly sent: { target: ChannelTarget; payload: NotificationPayload }[] = [];

  send(target: ChannelTarget, payload: NotificationPayload): Promise<SendResult> {
    this.sent.push({ target, payload });
    return Promise.resolve({ outcome: "sent" });
  }

  clear(): void {
    this.sent.length = 0;
  }
}
