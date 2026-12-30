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

function formatSqliteUtcMicros(epochMs: number, micros: number): string {
  const iso = new Date(epochMs).toISOString();
  const [day, rest] = iso.split("T");
  const hms = rest!.slice(0, 8);
  const frac = String(micros).padStart(6, "0");
  if (frac === "000000") return `${day} ${hms}`;
  return `${day} ${hms}.${frac}`;
}

type WallInstant = {
  epochNanoseconds: bigint;
  add(duration: { hours: number }): WallInstant;
};

const { Temporal } = globalThis as unknown as { Temporal: { Now: { instant(): WallInstant }; Instant: { from(text: string): WallInstant } } };

function wallClock(): { instant(): WallInstant } {
  return Temporal.Now;
}

function sqliteFromInstant(instant: WallInstant): string {
  const epochMicros = instant.epochNanoseconds / 1000n;
  const micros = Number(((epochMicros % 1_000_000n) + 1_000_000n) % 1_000_000n);
  const epochMs = Number(epochMicros / 1000n);
  return formatSqliteUtcMicros(epochMs, micros);
}

export function utcNowSqlite(): string {
  return sqliteFromInstant(wallClock().instant());
}

/** An ISO timestamp from a request, as stored. Without an offset it is UTC. Null when it is not a timestamp. */
export function sqliteFromInput(value: string): string | null {
  try {
    return sqliteFromInstant(Temporal.Instant.from(/(?:z|[+-]\d{2}:?\d{2})$/i.test(value) ? value : `${value}Z`));
  } catch {
    return null;
  }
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

export function addHoursSqlite(hours: number, from?: Date): string {
  if (from) return formatSqliteUtc(new Date(from.getTime() + hours * 3600 * 1000));
  return sqliteFromInstant(wallClock().instant().add({ hours }));
}

export function isExpired(expiresAt: string, now = new Date()): boolean {
  const parsed = parseSqliteUtc(expiresAt);
  return !parsed || parsed.getTime() < now.getTime();
}

export function addSecondsSqlite(seconds: number, from = new Date()): string {
  return formatSqliteUtc(new Date(from.getTime() + seconds * 1000));
}
