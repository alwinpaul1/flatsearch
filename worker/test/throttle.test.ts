import { expect, test } from "vitest";

import { BLOCK_MS, clientKey, FailedAuthThrottle, FAILURES_PER_WINDOW, WINDOW_MS } from "../src/throttle";

test("an address is blocked after too many failures and released later", async () => {
  let now = 1_000_000;
  const throttle = new FailedAuthThrottle(() => now);
  for (let n = 1; n < FAILURES_PER_WINDOW; n++) expect(await throttle.fail("1.2.3.4")).toBe(false);
  expect(throttle.retryAfter("1.2.3.4")).toBe(0);
  expect(await throttle.fail("1.2.3.4")).toBe(true);
  expect(throttle.retryAfter("1.2.3.4")).toBe(BLOCK_MS / 1000);
  expect(throttle.retryAfter("5.6.7.8")).toBe(0);
  now += BLOCK_MS + 1;
  expect(throttle.retryAfter("1.2.3.4")).toBe(0);
});

test("old failures fall out of the window", async () => {
  let now = 1_000_000;
  const throttle = new FailedAuthThrottle(() => now);
  for (let n = 1; n < FAILURES_PER_WINDOW; n++) await throttle.fail("1.2.3.4");
  now += WINDOW_MS + 1;
  expect(await throttle.fail("1.2.3.4")).toBe(false);
  expect(throttle.retryAfter("1.2.3.4")).toBe(0);
});

test("the shared limiter blocks before the local count is reached and its errors never block", async () => {
  const throttle = new FailedAuthThrottle(() => 1_000_000);
  const keys: string[] = [];
  const limiter = { limit: async ({ key }: { key: string }) => (keys.push(key), { success: false }) };
  expect(await throttle.fail("9.9.9.9", limiter)).toBe(true);
  expect(keys).toEqual(["9.9.9.9"]);
  expect(throttle.retryAfter("9.9.9.9")).toBeGreaterThan(0);
  const broken = { limit: async () => { throw new Error("down"); } };
  expect(await throttle.fail("8.8.8.8", broken)).toBe(false);
});

test("the tables stay bounded under a flood of addresses", async () => {
  const throttle = new FailedAuthThrottle(() => 1_000_000);
  for (let n = 0; n < 6000; n++) await throttle.fail(`10.0.${n >> 8}.${n & 255}`);
  const sizes = throttle as unknown as { failures: Map<string, number[]>; blocked: Map<string, number> };
  expect(sizes.failures.size).toBeLessThanOrEqual(5000);
});

test("IPv6 clients are grouped by /64 so rotating the suffix does not reset the count", () => {
  expect(clientKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe("2001:db8:1:2::/64");
  expect(clientKey("2001:0db8:0001:0002::1")).toBe("2001:db8:1:2::/64");
  expect(clientKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
  expect(clientKey("::1")).toBe("0:0:0:0::/64");
  expect(clientKey("203.0.113.9")).toBe("203.0.113.9");
  expect(clientKey(null)).toBe("unknown");
});
