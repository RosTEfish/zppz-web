/** Naive UTC timestamps stored as SQLite text, matching SQLAlchemy. */

const NAIVE_RE =
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?$/;

export function utcNow(): Date {
  return new Date();
}

export function pad(value: number, width = 2): string {
  return String(value).padStart(width, "0");
}

/** SQLAlchemy writes DATETIME as `YYYY-MM-DD HH:MM:SS[.ffffff]`. */
export function formatSqliteUtc(date: Date): string {
  const iso = date.toISOString();
  const [day, rest] = iso.split("T");
  const time = rest!.replace("Z", "");
  const [hms, frac = "000"] = time.split(".");
  const micros = (frac + "000000").slice(0, 6);
  if (micros === "000000") {
    return `${day} ${hms}`;
  }
  return `${day} ${hms}.${micros}`;
}

export function utcNowSqlite(): string {
  return formatSqliteUtc(new Date());
}

export function parseSqliteUtc(value: string | Date | null | undefined): Date | null {
  if (value == null) return null;
  if (value instanceof Date) return value;
  const match = NAIVE_RE.exec(value.trim());
  if (!match) {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  const [, y, m, d, hh, mm, ss, frac] = match;
  const ms = frac ? Number((frac + "000").slice(0, 3)) : 0;
  return new Date(Date.UTC(Number(y), Number(m) - 1, Number(d), Number(hh), Number(mm), Number(ss), ms));
}

/** Pydantic naive datetime JSON: no timezone, 6-digit micros when present. */
export function formatNaiveJson(value: string | Date | null | undefined): string | null {
  if (value == null) return null;
  const raw = typeof value === "string" ? value : formatSqliteUtc(value);
  const match = NAIVE_RE.exec(raw.trim());
  if (!match) return raw.replace(" ", "T");
  const [, y, m, d, hh, mm, ss, frac] = match;
  if (!frac || /^0+$/.test(frac)) {
    return `${y}-${m}-${d}T${hh}:${mm}:${ss}`;
  }
  return `${y}-${m}-${d}T${hh}:${mm}:${ss}.${(frac + "000000").slice(0, 6)}`;
}

/** Aware UTC JSON with a Z suffix, used for phase windows and server_time. */
export function formatAwareJson(value: string | Date | null | undefined): string | null {
  const naive = formatNaiveJson(value);
  return naive ? `${naive}Z` : null;
}

export function utcIso(value: string | Date): string {
  const date = typeof value === "string" ? parseSqliteUtc(value) : value;
  if (!date) return "";
  return date.toISOString().replace(/\.\d{3}Z$/, "Z").replace(".000Z", "Z");
}

export function addHoursSqlite(hours: number, from = new Date()): string {
  return formatSqliteUtc(new Date(from.getTime() + hours * 3600 * 1000));
}

export function isExpired(expiresAt: string, now = new Date()): boolean {
  const parsed = parseSqliteUtc(expiresAt);
  return !parsed || parsed.getTime() < now.getTime();
}
