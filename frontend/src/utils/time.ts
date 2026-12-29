export const BUSINESS_TIMEZONE = "Asia/Shanghai";

const NAIVE_TIMESTAMP = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/;

/** Parse an API timestamp. Naive values are stored/returned as UTC by the backend. */
export function parseApiTime(value?: string | null): Date | null {
  if (!value) return null;
  const text = value.trim();
  if (!text) return null;
  const normalized = NAIVE_TIMESTAMP.test(text) ? `${text.replace(" ", "T")}Z` : text;
  const date = new Date(normalized);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function formatTime(value?: string | null): string {
  if (!value) return "未设置";
  const date = parseApiTime(value);
  if (!date) return String(value);
  return date.toLocaleString("zh-CN", { timeZone: BUSINESS_TIMEZONE, hour12: false });
}

const PHASE_DATE_TIME_FORMATTER = new Intl.DateTimeFormat("zh-CN", {
  timeZone: BUSINESS_TIMEZONE,
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

export function formatPhaseDateTime(value: string): string {
  const date = parseApiTime(value);
  return date ? PHASE_DATE_TIME_FORMATTER.format(date) : value;
}
