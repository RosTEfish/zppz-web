import { describe, expect, test } from "bun:test";
import { formatAwareJson, formatNaiveJson, formatSqliteUtc, parseSqliteUtc, utcNowSqlite } from "../src/core/time.ts";
import { casefold } from "../src/core/casefold.ts";

describe("utc timestamps", () => {
  test("sqlite text round-trips as UTC, not local time", () => {
    const parsed = parseSqliteUtc("2026-01-02 03:04:05.123456");
    expect(parsed?.toISOString()).toBe("2026-01-02T03:04:05.123Z");
    expect(formatNaiveJson("2026-01-02 03:04:05")).toBe("2026-01-02T03:04:05");
    expect(formatNaiveJson("2026-01-02 03:04:05.123456")).toBe("2026-01-02T03:04:05.123456");
    expect(formatAwareJson("2026-01-02 03:04:05")).toBe("2026-01-02T03:04:05Z");
  });

  test("writes SQLAlchemy-compatible sqlite text", () => {
    const text = formatSqliteUtc(new Date("2026-01-02T03:04:05.123Z"));
    expect(text.startsWith("2026-01-02 03:04:05")).toBe(true);
  });

  test("keeps stored microseconds when reading sqlite text", () => {
    expect(formatNaiveJson("2026-01-02 03:04:05.930445")).toBe("2026-01-02T03:04:05.930445");
  });

  test("writes new sqlite timestamps with microseconds", () => {
    const samples = Array.from({ length: 8 }, () => utcNowSqlite());
    expect(samples.every((text) => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{6})?$/.test(text))).toBe(true);
    expect(samples.some((text) => /\.\d{3}[1-9]\d{2}$/.test(text) || /\.\d{4}[1-9]\d$/.test(text) || /\.\d{5}[1-9]$/.test(text))).toBe(true);
  });
});

describe("casefold", () => {
  test("matches Python casefold for sharp s and dotted I", () => {
    expect(casefold("Straße")).toBe("strasse");
    expect(casefold("İ")).toBe("i\u0307");
  });
});
