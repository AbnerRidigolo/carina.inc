import { describe, expect, it } from "vitest";
import { classifyHttp, nextAttemptDelayMs } from "./retry-policy.js";

describe("classifyHttp", () => {
  it.each([200, 204, 299])("%i → sent", (s) => expect(classifyHttp(s)).toBe("sent"));
  it.each([500, 503, 599, 408, 429])("%i → retry", (s) => expect(classifyHttp(s)).toBe("retry"));
  it.each([400, 401, 404, 410, 301, 302, 100])("%i → fail", (s) =>
    expect(classifyHttp(s)).toBe("fail"),
  );
});

describe("nextAttemptDelayMs", () => {
  it("escada: 1 min, 5 min, 30 min, 2 h, depois null", () => {
    expect(nextAttemptDelayMs(1)).toBe(60_000);
    expect(nextAttemptDelayMs(2)).toBe(300_000);
    expect(nextAttemptDelayMs(3)).toBe(1_800_000);
    expect(nextAttemptDelayMs(4)).toBe(7_200_000);
    expect(nextAttemptDelayMs(5)).toBeNull();
    expect(nextAttemptDelayMs(9)).toBeNull();
  });
});
