import { createHmac } from "node:crypto";

/** `X-Carina-Signature`: `v1=<hex HMAC-SHA256(segredo, "<timestamp>.<corpo>")>`. */
export function signPayload(secret: string, timestamp: number, body: string): string {
  return `v1=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}
