import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, resolve } from "node:path";
import type { Database } from "bun:sqlite";
import { getSettings, repoRoot } from "../core/config.ts";
import { ApiError } from "../core/errors.ts";
import { hasRole, isOwner, OWNER_INHERITED_ROLES, publicUserPayload, userPayload, type UserRow } from "../core/roles.ts";
import { loadUserWithRoles } from "../core/session.ts";
import { formatAwareJson, formatNaiveJson, utcNowSqlite } from "../core/time.ts";
import { getDb, transaction } from "../db/client.ts";
import { fileStatHeaders } from "../modules/storage/downloads.ts";
import { can, getPhaseStatus, PHASES } from "../modules/events/phasePolicy.ts";
import { createEventWithDefaults } from "../modules/events/defaults.ts";

export const FRONTEND_HTML_CACHE_CONTROL = "public, max-age=0, s-maxage=60, stale-while-revalidate=300";
export const TEXT_RESOURCE_CACHE_CONTROL = "public, max-age=300";
export const PUBLIC_API_CACHE_CONTROL = "public, max-age=30, s-maxage=30, stale-while-revalidate=60";
export const ANONYMOUS_BOOTSTRAP_CACHE_CONTROL = "public, max-age=0, s-maxage=30, stale-while-revalidate=60";

export function requireRoles(user: UserRow, roles: string[]): void {
  if (isOwner(user) && roles.some((role) => OWNER_INHERITED_ROLES.has(role))) return;
  if (roles.some((role) => hasRole(user, role))) return;
  throw new ApiError(403, "没有权限执行此操作");
}

export function currentEventId(db: Database = getDb()): number {
  const current = () => db.query("SELECT id FROM events WHERE is_current = 1").get() as { id: number } | null;
  const event = current();
  if (event) return event.id;
  return transaction(db, () => {
    const raced = current();
    if (raced) return raced.id;
    return createEventWithDefaults(db);
  });
}

export function eventRead(db: Database, eventId: number) {
  const event = db.query("SELECT * FROM events WHERE id = ?").get(eventId) as Record<string, unknown>;
  const settings = db.query("SELECT * FROM event_settings WHERE event_id = ?").get(eventId) as Record<string, unknown>;
  return {
    id: event.id,
    name: event.name,
    slug: event.slug,
    is_current: Boolean(event.is_current),
    settings: {
      participant_song_limit: settings.participant_song_limit,
      audience_song_limit: settings.audience_song_limit,
      draw_songs_per_participant: settings.draw_songs_per_participant,
      true_love_vote_limit_below_14: settings.true_love_vote_limit_below_14,
      true_love_vote_limit_at_least_14: settings.true_love_vote_limit_at_least_14,
      funny_vote_limit: settings.funny_vote_limit,
      announcement_text: settings.announcement_text,
      phase_mode: settings.phase_mode,
      manual_phase: settings.manual_phase,
    },
  };
}

export function serializeSong(db: Database, song: Record<string, unknown>, includePrivate = false) {
  const submitter = song.submitted_by_id ? loadUserWithRoles(db, Number(song.submitted_by_id)) : null;
  return {
    id: song.id,
    song_name: song.song_name,
    artist: song.artist,
    song_type: song.song_type,
    remark: song.remark,
    submitter: submitter ? (includePrivate ? userPayload(submitter) : publicUserPayload(submitter)) : null,
    created_at: formatNaiveJson(String(song.created_at)),
  };
}

export function serializeSubmission(db: Database, item: Record<string, unknown>, includePrivate = false) {
  const user = item.user_id ? loadUserWithRoles(db, Number(item.user_id)) : null;
  const song = item.source_song_id
    ? (db.query("SELECT * FROM songs WHERE id = ?").get(item.source_song_id as number) as Record<string, unknown> | null)
    : null;
  const preview = db
    .query("SELECT * FROM preview_bundles WHERE source_type = 'submission' AND source_id = ?")
    .get(item.id as number) as Record<string, unknown> | null;
  const duration = item.track_duration_seconds == null ? null : Number(item.track_duration_seconds);
  return {
    id: item.id,
    file_name: item.file_name,
    file_size: item.file_size,
    review_status: item.review_status,
    review_note: item.review_note,
    source_kind: item.source_kind,
    track: item.track,
    track_duration_seconds: duration,
    has_readme: Boolean(item.has_readme),
    is_long_track: Boolean(duration != null && duration > 240),
    public_package_ready: item.public_package_status === "ready" || Boolean(item.public_storage_path),
    public_package_status: item.public_package_status,
    public_package_message: item.public_package_message,
    validation: {
      maidata: true,
      track: true,
      background: true,
      duration: Boolean(duration && duration > 0),
    },
    preview_status: preview?.status ?? null,
    preview_message: preview?.error_message ?? "",
    video_status: preview?.video_status ?? "none",
    video_message: preview?.video_error_message ?? "",
    source_song: song ? serializeSong(db, song, includePrivate) : null,
    user: user ? (includePrivate ? userPayload(user) : publicUserPayload(user)) : null,
    created_at: formatNaiveJson(String(item.created_at)),
  };
}

export function latestFile(folder: string, suffixes: Set<string>): string | null {
  const dir = resolve(getSettings().assetsDir, folder);
  if (!existsSync(dir)) return null;
  const files = [...new Bun.Glob("*").scanSync({ cwd: dir })]
    .map((name) => resolve(dir, name))
    .filter((path) => statSync(path).isFile() && suffixes.has(extname(path).toLowerCase()))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  return files[0] ?? null;
}

export function contentTypeFor(path: string): string {
  switch (extname(path).toLowerCase()) {
    case ".js":
    case ".mjs":
      return "text/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".html":
    case ".htm":
      return "text/html; charset=utf-8";
    case ".json":
      return "application/json";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    case ".ico":
      return "image/vnd.microsoft.icon";
    case ".woff":
      return "font/woff";
    case ".woff2":
      return "font/woff2";
    case ".txt":
      return "text/plain; charset=utf-8";
    case ".webmanifest":
      return "application/manifest+json";
    case ".wasm":
      return "application/wasm";
    case ".pdf":
      return "application/pdf";
    default:
      return "application/octet-stream";
  }
}

export function fileResponse(path: string, headers: Record<string, string>, mediaType?: string): Response {
  const bytes = readFileSync(path);
  return new Response(bytes, {
    headers: { ...fileStatHeaders(path), "content-type": mediaType ?? contentTypeFor(path), ...headers },
  });
}

export function frontendDist(): string {
  return resolve(repoRoot(), "frontend/dist");
}

export function requireCapability(
  db: Database,
  capability: "song_pool_edit" | "submission" | "swap" | "normal_submission_public" | "author_guess" | "quality_vote",
  detail: string,
): void {
  if (!getPhaseStatus(db).capabilities[capability]) throw new ApiError(409, detail);
}

export function count(db: Database, sql: string, ...params: Array<string | number>): number {
  return (db.query(sql).get(...params) as { n: number }).n;
}

export function guessAvailability(db: Database = getDb()): { available: boolean } {
  const eventId = currentEventId(db);
  const publicOnly = !can(getPhaseStatus(db), "normal_submission_public");
  const available = publicOnly
    ? db.query("SELECT id FROM guess_charts WHERE event_id = ? AND source_submission_type IN ('admin','j','exhibition') LIMIT 1").get(eventId)
    : db.query("SELECT id FROM guess_charts WHERE event_id = ? LIMIT 1").get(eventId);
  return { available: Boolean(available) };
}

export function phaseSchedule(db: Database = getDb()) {
  const eventId = currentEventId(db);
  const settings = db.query("SELECT * FROM event_settings WHERE event_id = ?").get(eventId) as Record<string, unknown>;
  const phases = db.query("SELECT * FROM event_phases WHERE event_id = ?").all(eventId) as Array<Record<string, unknown>>;
  const snapshots = db
    .query("SELECT * FROM event_phase_snapshots WHERE event_id = ? ORDER BY starts_at ASC, id ASC")
    .all(eventId) as Array<Record<string, unknown>>;
  const status = getPhaseStatus(db);
  return {
    event_id: eventId,
    phase_mode: settings.phase_mode,
    manual_phase: settings.manual_phase,
    timezone: "Asia/Shanghai",
    server_time: formatAwareJson(utcNowSqlite()),
    phases: phases
      .filter((row) => PHASES.includes(row.phase as (typeof PHASES)[number]))
      .sort((a, b) => String(a.starts_at).localeCompare(String(b.starts_at)))
      .map((row) => ({
        id: row.id,
        phase: row.phase,
        starts_at: formatAwareJson(String(row.starts_at)),
        ends_at: formatAwareJson(String(row.ends_at)),
      })),
    phase_snapshots: snapshots.map((row) => ({
      id: row.id,
      original_phase: row.original_phase,
      starts_at: formatAwareJson(String(row.starts_at)),
      ends_at: formatAwareJson(String(row.ends_at)),
      source_id: row.source_id,
      migration_revision: row.migration_revision,
      created_at: row.created_at ? formatAwareJson(String(row.created_at)) : null,
    })),
    active_phase: status.active_phase,
    capabilities: status.capabilities,
    next_transition_at: status.next_transition_at ? formatAwareJson(status.next_transition_at) : null,
  };
}
