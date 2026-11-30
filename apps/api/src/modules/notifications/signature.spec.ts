import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { signPayload } from "./signature.js";

describe("signPayload", () => {
  it("v1=<hex HMAC-SHA256(segredo, 'ts.corpo')>", () => {
    const body = '{"a":1}';
    const expected = createHmac("sha256", "whsec_test").update(`1700000000.${body}`).digest("hex");
    expect(signPayload("whsec_test", 1700000000, body)).toBe(`v1=${expected}`);
  });

  it("muda com o timestamp, o corpo e o segredo", () => {
    const base = signPayload("s", 1, "b");
    expect(signPayload("s", 2, "b")).not.toBe(base);
    expect(signPayload("s", 1, "c")).not.toBe(base);
    expect(signPayload("t", 1, "b")).not.toBe(base);
  });
});
