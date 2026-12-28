import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Database } from "bun:sqlite";
import { getSettings } from "../../core/config.ts";
import { ADMIN_ROLE, OWNER_ROLE } from "../../core/roles.ts";
import { utcNowSqlite } from "../../core/time.ts";
import { tableExists, transaction } from "../../db/client.ts";
import { recordSources } from "../realtime/outbox.ts";
import { enqueueStorageDeletion, extractedObjectKeys } from "../storage/chartStorage.ts";
import { drainStorageDeletions } from "../submissions/processing.ts";

export const RESET_CONFIRMATION = "清除全部数据";

let resetChain = Promise.resolve();

function withResetLock<T>(work: () => Promise<T>): Promise<T> {
  const run = resetChain.then(work, work);
  resetChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function deleteRows(db: Database, sql: string, ...params: Array<string | number>): number {
  return Number(db.query(sql).run(...params).changes ?? 0);
}

function ids(db: Database, sql: string, ...params: Array<string | number>): number[] {
  return (db.query(sql).all(...params) as Array<{ id: number }>).map((row) => row.id);
}

function inClause(values: number[]): string {
  return values.map(() => "?").join(", ");
}

class FileQuarantine {
  root: string | null = null;
  moved: Array<[string, string]> = [];

  stage(): void {
    const settings = getSettings();
    this.root = resolve(settings.dataDir, `.reset-quarantine-${crypto.randomUUID().replaceAll("-", "")}`);
    mkdirSync(this.root, { recursive: false });
    try {
      for (const [source, relative] of [
        [resolve(settings.uploadsDir, "events"), "uploads/events"],
        [resolve(settings.assetsDir, "guess-covers"), "assets/guess-covers"],
      ] as const) {
        if (existsSync(source)) {
          const destination = resolve(this.root, relative);
          mkdirSync(dirname(destination), { recursive: true });
          renameSync(source, destination);
          this.moved.push([source, destination]);
        }
        mkdirSync(source, { recursive: true });
      }
    } catch (error) {
      this.restore();
      throw error;
    }
  }

  restore(): void {
    for (const [source, destination] of [...this.moved].reverse()) {
      try {
        if (existsSync(source)) rmSync(source, { recursive: true, force: true });
        if (existsSync(destination)) {
          mkdirSync(dirname(source), { recursive: true });
          renameSync(destination, source);
        }
      } catch (error) {
        console.error("Failed to restore reset quarantine path", source, error);
      }
    }
    this.moved = [];
    this.removeRoot();
  }

  finalize(): string[] {
    try {
      this.removeRoot();
      return [];
    } catch (error) {
      return [`临时文件清理失败：${error instanceof Error ? error.message : String(error)}`];
    }
  }

  private removeRoot(): void {
    if (this.root && existsSync(this.root)) rmSync(this.root, { recursive: true, force: true });
    this.root = null;
  }
}

function prunePermissionsFile(privilegedCodes: Set<string>): [number, string[]] {
  const path = resolve(getSettings().dataDir, "permissions.json");
  if (!existsSync(path)) return [0, []];
  let payload: { users?: unknown };
  try {
    payload = JSON.parse(readFileSync(path, "utf8")) as { users?: unknown };
  } catch (error) {
    return [0, [`权限配置未清理：${error instanceof Error ? error.message : String(error)}`]];
  }
  if (!Array.isArray(payload.users)) return [0, ["权限配置未清理：users 不是数组"]];
  const kept = payload.users.filter((row) => row && typeof row === "object" && privilegedCodes.has(String((row as { user_code?: unknown }).user_code ?? "").trim()));
  const removed = payload.users.length - kept.length;
  if (removed === 0) return [0, []];
  payload.users = kept;
  const temporary = resolve(getSettings().dataDir, `.permissions.json.${crypto.randomUUID().replaceAll("-", "")}.tmp`);
  try {
    writeFileSync(temporary, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    return [0, [`权限配置未清理：${error instanceof Error ? error.message : String(error)}`]];
  }
  return [removed, []];
}

function resetDatabase(db: Database, currentEventId: number): Record<string, number> {
  const eventIds = ids(db, "SELECT id FROM events");
  const otherEventIds = eventIds.filter((eventId) => eventId !== currentEventId);
  const chartIds = eventIds.length ? ids(db, `SELECT id FROM guess_charts WHERE event_id IN (${inClause(eventIds)})`, ...eventIds) : [];
  const swapRoundIds = eventIds.length ? ids(db, `SELECT id FROM swap_rounds WHERE event_id IN (${inClause(eventIds)})`, ...eventIds) : [];
  const requestIds = swapRoundIds.length ? ids(db, `SELECT id FROM swap_requests WHERE round_id IN (${inClause(swapRoundIds)})`, ...swapRoundIds) : [];
  const webhookEventIds = eventIds.length && tableExists(db, "webhook_events")
    ? ids(db, `SELECT id FROM webhook_events WHERE event_id IN (${inClause(eventIds)})`, ...eventIds)
    : [];

  const deleted: Record<string, number> = {};
  if (webhookEventIds.length) {
    deleted.webhook_deliveries = deleteRows(db, `DELETE FROM webhook_deliveries WHERE webhook_event_id IN (${inClause(webhookEventIds)})`, ...webhookEventIds);
    deleted.webhook_event_assets = deleteRows(db, `DELETE FROM webhook_event_assets WHERE webhook_event_id IN (${inClause(webhookEventIds)})`, ...webhookEventIds);
    deleted.webhook_events = deleteRows(db, `DELETE FROM webhook_events WHERE id IN (${inClause(webhookEventIds)})`, ...webhookEventIds);
  } else {
    deleted.webhook_deliveries = 0;
    deleted.webhook_event_assets = 0;
    deleted.webhook_events = 0;
  }
  deleted.chart_publication_states = eventIds.length && tableExists(db, "chart_publication_states")
    ? deleteRows(db, `DELETE FROM chart_publication_states WHERE event_id IN (${inClause(eventIds)})`, ...eventIds)
    : 0;
  deleted.swap_request_items = requestIds.length
    ? deleteRows(db, `DELETE FROM swap_request_items WHERE request_id IN (${inClause(requestIds)})`, ...requestIds)
    : 0;
  if (swapRoundIds.length) {
    deleted.swap_requests = deleteRows(db, `DELETE FROM swap_requests WHERE round_id IN (${inClause(swapRoundIds)})`, ...swapRoundIds);
    deleted.swap_rounds = deleteRows(db, `DELETE FROM swap_rounds WHERE id IN (${inClause(swapRoundIds)})`, ...swapRoundIds);
  } else {
    deleted.swap_requests = 0;
    deleted.swap_rounds = 0;
  }
  deleted.swap_excluded_songs = eventIds.length
    ? deleteRows(db, `DELETE FROM swap_excluded_songs WHERE event_id IN (${inClause(eventIds)})`, ...eventIds)
    : 0;
  deleted.event_phase_snapshots = eventIds.length
    ? deleteRows(db, `DELETE FROM event_phase_snapshots WHERE event_id IN (${inClause(eventIds)})`, ...eventIds)
    : 0;
  if (chartIds.length) {
    deleted.guess_votes = deleteRows(db, `DELETE FROM guess_votes WHERE chart_id IN (${inClause(chartIds)})`, ...chartIds);
    deleted.guess_comments = deleteRows(db, `DELETE FROM guess_comments WHERE chart_id IN (${inClause(chartIds)})`, ...chartIds);
    deleted.guess_author_guesses = deleteRows(db, `DELETE FROM guess_author_guesses WHERE chart_id IN (${inClause(chartIds)})`, ...chartIds);
  } else {
    deleted.guess_votes = 0;
    deleted.guess_comments = 0;
    deleted.guess_author_guesses = 0;
  }
  deleted.guess_charts = chartIds.length ? deleteRows(db, `DELETE FROM guess_charts WHERE id IN (${inClause(chartIds)})`, ...chartIds) : 0;
  deleted.guess_author_candidates = eventIds.length
    ? deleteRows(db, `DELETE FROM guess_author_candidates WHERE event_id IN (${inClause(eventIds)})`, ...eventIds)
    : 0;
  deleted.import_issues = eventIds.length ? deleteRows(db, `DELETE FROM import_issues WHERE event_id IN (${inClause(eventIds)})`, ...eventIds) : 0;
  deleted.submission_processing_jobs = eventIds.length && tableExists(db, "submission_processing_jobs")
    ? deleteRows(db, `DELETE FROM submission_processing_jobs WHERE event_id IN (${inClause(eventIds)})`, ...eventIds)
    : 0;
  deleted.submission_upload_intents = eventIds.length && tableExists(db, "submission_upload_intents")
    ? deleteRows(db, `DELETE FROM submission_upload_intents WHERE event_id IN (${inClause(eventIds)})`, ...eventIds)
    : 0;
  deleted.preview_bundles = eventIds.length && tableExists(db, "preview_bundles")
    ? deleteRows(db, `DELETE FROM preview_bundles WHERE event_id IN (${inClause(eventIds)})`, ...eventIds)
    : 0;
  deleted.submissions = eventIds.length ? deleteRows(db, `DELETE FROM submissions WHERE event_id IN (${inClause(eventIds)})`, ...eventIds) : 0;
  deleted.j_track_submissions = eventIds.length
    ? deleteRows(db, `DELETE FROM j_track_submissions WHERE event_id IN (${inClause(eventIds)})`, ...eventIds)
    : 0;
  deleted.admin_guess_archives = eventIds.length
    ? deleteRows(db, `DELETE FROM admin_guess_archives WHERE event_id IN (${inClause(eventIds)})`, ...eventIds)
    : 0;
  deleted.draw_assignments = eventIds.length
    ? deleteRows(db, `DELETE FROM draw_assignments WHERE event_id IN (${inClause(eventIds)})`, ...eventIds)
    : 0;
  deleted.songs = eventIds.length ? deleteRows(db, `DELETE FROM songs WHERE event_id IN (${inClause(eventIds)})`, ...eventIds) : 0;
  deleted.event_phases = eventIds.length ? deleteRows(db, `DELETE FROM event_phases WHERE event_id IN (${inClause(eventIds)})`, ...eventIds) : 0;
  deleted.event_settings = eventIds.length ? deleteRows(db, `DELETE FROM event_settings WHERE event_id IN (${inClause(eventIds)})`, ...eventIds) : 0;
  deleted.events = otherEventIds.length ? deleteRows(db, `DELETE FROM events WHERE id IN (${inClause(otherEventIds)})`, ...otherEventIds) : 0;

  const now = utcNowSqlite();
  db.query(
    `INSERT INTO event_settings (
      event_id, participant_song_limit, audience_song_limit, draw_songs_per_participant,
      true_love_vote_limit_below_14, true_love_vote_limit_at_least_14, funny_vote_limit,
      announcement_text, guess_chart_metadata_version, phase_mode, manual_phase, created_at, updated_at
    ) VALUES (?, 5, 3, 1, 3, 3, 3, '', 1, 'manual', 'registration', ?, ?)`,
  ).run(currentEventId, now, now);

  const adminIds = ids(
    db,
    `SELECT DISTINCT users.id AS id FROM users
     JOIN user_roles ON user_roles.user_id = users.id
     JOIN roles ON roles.id = user_roles.role_id
     WHERE roles.name IN (?, ?)`,
    ADMIN_ROLE,
    OWNER_ROLE,
  );
  deleted.sessions = deleteRows(db, "DELETE FROM user_sessions");
  const nonAdminUserIds = adminIds.length
    ? ids(db, `SELECT id FROM users WHERE id NOT IN (${inClause(adminIds)})`, ...adminIds)
    : ids(db, "SELECT id FROM users");
  if (nonAdminUserIds.length) {
    deleted.user_roles = deleteRows(db, `DELETE FROM user_roles WHERE user_id IN (${inClause(nonAdminUserIds)})`, ...nonAdminUserIds);
    deleted.users = deleteRows(db, `DELETE FROM users WHERE id IN (${inClause(nonAdminUserIds)})`, ...nonAdminUserIds);
  } else {
    deleted.user_roles = 0;
    deleted.users = 0;
  }
  return deleted;
}

const CHART_PATHS = "SELECT storage_path FROM submissions UNION SELECT storage_path FROM admin_guess_archives";

function chartPaths(db: Database): string[] {
  return (db.query(CHART_PATHS).all() as Array<{ storage_path: string | null }>).flatMap((row) => row.storage_path || []);
}

/** Object listing is async, so it runs before the reset transaction. */
async function listChartObjects(db: Database): Promise<Map<string, string[]>> {
  const objects = new Map<string, string[]>();
  for (const path of chartPaths(db)) objects.set(path, await extractedObjectKeys(path));
  return objects;
}

/** Queued in the reset transaction, so a failed reset never deletes files that are still in use. */
function enqueueStoredObjects(db: Database, chartObjects: Map<string, string[]>): void {
  for (const path of chartPaths(db)) for (const key of chartObjects.get(path) ?? [path]) enqueueStorageDeletion(db, key);
  const columns: Array<[string, string]> = [
    ["submissions", "public_storage_path"],
    ["preview_bundles", "maidata_key"],
    ["preview_bundles", "track_key"],
    ["preview_bundles", "background_key"],
    ["preview_bundles", "video_key"],
    ["submission_upload_intents", "object_key"],
    ["webhook_event_assets", "object_key"],
  ];
  for (const [table, column] of columns) {
    if (!tableExists(db, table)) continue;
    const rows = db.query(`SELECT ${column} AS object_key FROM ${table} WHERE ${column} IS NOT NULL`).all() as Array<{ object_key: string }>;
    for (const row of rows) enqueueStorageDeletion(db, row.object_key);
  }
}

export async function resetAllData(db: Database): Promise<Record<string, unknown>> {
  return withResetLock(async () => {
    const current = db.query("SELECT id, name, slug FROM events WHERE is_current = 1").get() as
      | { id: number; name: string; slug: string }
      | null;
    if (!current) throw new Error("当前赛事不存在");
    const chartObjects = await listChartObjects(db);
    const quarantine = new FileQuarantine();
    quarantine.stage();
    let deleted: Record<string, number>;
    try {
      deleted = transaction(db, () => {
        enqueueStoredObjects(db, chartObjects);
        const counts = resetDatabase(db, current.id);
        recordSources(db, "contest.updated", ["EventSetting"]);
        return counts;
      });
    } catch (error) {
      quarantine.restore();
      throw error;
    }
    const warnings = quarantine.finalize();
    await drainStorageDeletions();
    const privilegedCodes = new Set(
      (
        db
          .query(
            `SELECT DISTINCT users.user_code AS user_code FROM users
             JOIN user_roles ON user_roles.user_id = users.id
             JOIN roles ON roles.id = user_roles.role_id
             WHERE roles.name IN (?, ?)`,
          )
          .all(ADMIN_ROLE, OWNER_ROLE) as Array<{ user_code: string }>
      ).map((row) => row.user_code),
    );
    const [removedPermissionRows, permissionWarnings] = prunePermissionsFile(privilegedCodes);
    warnings.push(...permissionWarnings);
    deleted.permissions_users = removedPermissionRows;
    return {
      message: "全部数据已清除，当前赛事已重置为报名阶段",
      event_id: current.id,
      event_name: current.name,
      event_slug: current.slug,
      deleted,
      file_cleanup_warnings: warnings,
    };
  });
}
