import { afterEach, expect, test } from "bun:test";
import { clientIpBudgetApplies, resolveClientIp } from "../src/core/clientIp.ts";
import { setup, teardown } from "./helpers.ts";

afterEach(teardown);

test("forwarded headers count only behind a trusted proxy", () => {
  const trusted = "127.0.0.1, ::1, 10.0.0.0/8, fd00::/8, not-a-network, 1.2.3.4/99";
  expect(resolveClientIp("203.0.113.9", "198.51.100.1", "198.51.100.2", trusted)).toBe("203.0.113.9");
  expect(resolveClientIp("127.0.0.1", "1.1.1.1, 198.51.100.1, 10.2.3.4", null, trusted)).toBe("198.51.100.1");
  expect(resolveClientIp("::ffff:127.0.0.1", "198.51.100.1", null, trusted)).toBe("198.51.100.1");
  expect(resolveClientIp("fd00::5", "[2001:db8::1]:443, garbage", null, trusted)).toBe("2001:db8::1");
  expect(resolveClientIp("::1", "garbage", "198.51.100.2", trusted)).toBe("198.51.100.2");
  expect(resolveClientIp("127.0.0.1", "10.0.0.1, 10.0.0.2", null, trusted)).toBe("10.0.0.1");
  expect(resolveClientIp("127.0.0.1", null, null, trusted)).toBe("127.0.0.1");
  expect(resolveClientIp(null, "198.51.100.1", null, trusted)).toBe("unknown");
  expect(clientIpBudgetApplies("10.0.0.1", trusted)).toBe(false);
  expect(clientIpBudgetApplies("198.51.100.1", trusted)).toBe(true);
});

/** Log in with a wrong password over a real socket. */
async function failedLogins(trustedProxies: string, headers: (attempt: number) => Record<string, string>, after: Record<string, string>) {
  const { app } = await setup({ TRUSTED_PROXIES: trustedProxies });
  app.listen({ port: 0, hostname: "127.0.0.1" });
  const login = async (extra: Record<string, string>) =>
    (
      await fetch(`http://127.0.0.1:${app.server!.port}/api/v1/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json", ...extra },
        body: JSON.stringify({ user_code: "nobody", password: "wrong-password" }),
      })
    ).status;
  try {
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 9; attempt += 1) statuses.push(await login(headers(attempt)));
    return { statuses, other: await login(after) };
  } finally {
    await app.stop(true);
  }
}

const LIMITED = [...Array<number>(8).fill(401), 429];

test("a direct client cannot change its rate limit address with headers", async () => {
  const forged = (attempt: number) => ({ "x-zppz-peer": `198.51.100.${attempt}`, "x-forwarded-for": `198.51.100.${attempt}`, "x-real-ip": `198.51.100.${attempt}` });
  expect(await failedLogins("10.0.0.1", forged, forged(99))).toEqual({ statuses: LIMITED, other: 429 });
}, 20_000);

test("behind the proxy, visitors are limited by the address the proxy appended", async () => {
  const forged = (attempt: number) => ({ "x-zppz-peer": `198.51.100.${attempt}`, "x-forwarded-for": `198.51.100.${attempt}, 203.0.113.7` });
  expect(await failedLogins("127.0.0.1", forged, { "x-forwarded-for": "203.0.113.8" })).toEqual({ statuses: LIMITED, other: 401 });
}, 20_000);
