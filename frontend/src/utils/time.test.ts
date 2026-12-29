import { describe, expect, it } from "vitest";
import { formatPhaseDateTime, formatTime, parseApiTime } from "./time";
import { chartGroupIdentity, compareChartLevels } from "./chart";

describe("API time parsing", () => {
  it("treats naive backend timestamps as UTC and displays Beijing time", () => {
    expect(parseApiTime("2026-07-17T12:00:00")?.toISOString()).toBe("2026-07-17T12:00:00.000Z");
    expect(formatTime("2026-07-17T12:00:00")).toContain("20:00:00");
    expect(formatPhaseDateTime("2026-07-17T12:00:00")).toBe("7/17 20:00");
  });

  it("keeps aware timestamps and handles missing values", () => {
    expect(parseApiTime("2026-07-17T12:00:00Z")?.toISOString()).toBe("2026-07-17T12:00:00.000Z");
    expect(parseApiTime("2026-07-17T20:00:00+08:00")?.toISOString()).toBe("2026-07-17T12:00:00.000Z");
    expect(formatTime(null)).toBe("未设置");
    expect(parseApiTime("not-a-time")).toBeNull();
  });
});

describe("chart helpers", () => {
  it("prefers server group identity and never falls back to the title group key", () => {
    expect(chartGroupIdentity({ id: 1, designer_guess_group: "submission:normal:9", source_submission_type: "normal", source_submission_id: 9 })).toBe("submission:normal:9");
    expect(chartGroupIdentity({ id: 2, source_submission_type: "normal", source_submission_id: 5 })).toBe("submission:normal:5");
    expect(chartGroupIdentity({ id: 3, source_submission_type: "admin", source_submission_id: null })).toBe("chart:3");
  });

  it("orders numeric chart levels before lexical fallbacks", () => {
    expect(compareChartLevels("13+", "14")).toBeLessThan(0);
    expect(compareChartLevels("13", "13+")).toBeLessThan(0);
    expect(compareChartLevels("14.5", "14")).toBeGreaterThan(0);
  });
});
