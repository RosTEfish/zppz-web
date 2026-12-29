import { casefold } from "../../core/casefold.ts";
import { SlidingWindowLimiter } from "../../core/windowLimiter.ts";

const AUTH_WINDOW_SECONDS = 15 * 60;
const LOGIN_FAILURE_LIMIT = 8;
const LOGIN_IP_FAILURE_LIMIT = 40;
const REGISTER_LIMIT = 30;
const PASSWORD_FAILURE_LIMIT = 8;
const PASSWORD_IP_FAILURE_LIMIT = 40;
const MAX_TRACKED_KEYS = 10_000;

const limiter = new SlidingWindowLimiter({ windowSeconds: AUTH_WINDOW_SECONDS, maxKeys: MAX_TRACKED_KEYS });

function keyOf(parts: string[]): string {
  return parts.join("\u0000");
}

export function resetLoginAttempts(): void {
  limiter.reset();
}

function accountKey(userCode: string): string {
  return casefold(userCode.trim()).slice(0, 128);
}

const retryAfter = (key: string, limit: number, now: number) => limiter.retryAfter(key, limit, now);
const record = (key: string, now: number) => limiter.record(key, now);

function longest(values: Array<number | null>): number | null {
  const present = values.filter((item): item is number => item != null);
  return present.length ? Math.max(...present) : null;
}

export function loginRetryAfter(clientIp: string, userCode: string, enforceIpBudget = true, now = Date.now() / 1000): number | null {
  const waits = [retryAfter(keyOf(["login", clientIp || "unknown", accountKey(userCode)]), LOGIN_FAILURE_LIMIT, now)];
  if (enforceIpBudget) waits.push(retryAfter(keyOf(["login-ip", clientIp || "unknown"]), LOGIN_IP_FAILURE_LIMIT, now));
  return longest(waits);
}

export function recordLoginFailure(clientIp: string, userCode: string, enforceIpBudget = true, now = Date.now() / 1000): void {
  record(keyOf(["login", clientIp || "unknown", accountKey(userCode)]), now);
  if (enforceIpBudget) record(keyOf(["login-ip", clientIp || "unknown"]), now);
}

export function clearLoginFailures(clientIp: string, userCode: string): void {
  limiter.clear(keyOf(["login", clientIp || "unknown", accountKey(userCode)]));
}

export function registrationRetryAfter(clientIp: string, now = Date.now() / 1000): number | null {
  return retryAfter(keyOf(["register", clientIp || "unknown"]), REGISTER_LIMIT, now);
}

export function recordRegistration(clientIp: string, now = Date.now() / 1000): void {
  record(keyOf(["register", clientIp || "unknown"]), now);
}

export function passwordChangeRetryAfter(
  clientIp: string,
  userCode: string,
  enforceIpBudget = true,
  now = Date.now() / 1000,
): number | null {
  const waits = [retryAfter(keyOf(["password", clientIp || "unknown", accountKey(userCode)]), PASSWORD_FAILURE_LIMIT, now)];
  if (enforceIpBudget) waits.push(retryAfter(keyOf(["password-ip", clientIp || "unknown"]), PASSWORD_IP_FAILURE_LIMIT, now));
  return longest(waits);
}

export function recordPasswordChangeFailure(
  clientIp: string,
  userCode: string,
  enforceIpBudget = true,
  now = Date.now() / 1000,
): void {
  record(keyOf(["password", clientIp || "unknown", accountKey(userCode)]), now);
  if (enforceIpBudget) record(keyOf(["password-ip", clientIp || "unknown"]), now);
}

export function clearPasswordChangeFailures(clientIp: string, userCode: string): void {
  limiter.clear(keyOf(["password", clientIp || "unknown", accountKey(userCode)]));
}
