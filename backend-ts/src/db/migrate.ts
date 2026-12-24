import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Database } from "bun:sqlite";
import { getSettings } from "../core/config.ts";
import { utcNowSqlite } from "../core/time.ts";
import { columnNames, tableExists } from "./client.ts";

export const LATEST_REVISION = "0021_domain_events";

const MIGRATIONS_DIR = resolve(import.meta.dir, "../../migrations");

export function listMigrationFiles(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith(".sql"))
    .sort();
}

function splitSql(sql: string): string[] {
  return sql
    .split(";")
    .map((part) =>
      part
        .split("\n")
        .filter((line) => !line.trim().startsWith("--"))
        .join("\n")
        .trim(),
    )
    .filter(Boolean);
}

function ignoreSqliteError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes("duplicate column name") ||
    message.includes("already exists") ||
    message.includes("no such column")
  );
}

function execStatement(db: Database, statement: string): void {
  try {
    db.exec(statement);
  } catch (error) {
    if (!ignoreSqliteError(error)) throw error;
  }
}

function purgeLegacySubmissions(db: Database): void {
  if (!tableExists(db, "events") || !tableExists(db, "submissions")) return;
  const events = db.query("SELECT id FROM events WHERE is_current = 1").all() as Array<{ id: number }>;
  const dataDir = getSettings().dataDir;
  const hasSource = columnNames(db, "submissions").has("source_song_id");
  for (const event of events) {
    const submissions = (
      hasSource
        ? db.query("SELECT id, storage_path, track FROM submissions WHERE event_id = ? AND source_song_id IS NULL").all(event.id)
        : db.query("SELECT id, storage_path, 'normal' AS track FROM submissions WHERE event_id = ?").all(event.id)
    ) as Array<{ id: number; storage_path: string; track: string }>;
    const jRows = tableExists(db, "j_track_submissions")
      ? (db.query("SELECT id, storage_path FROM j_track_submissions WHERE event_id = ?").all(event.id) as Array<{
          id: number;
          storage_path: string;
        }>)
      : [];
    const keys = new Set(submissions.map((row) => `${row.track || "normal"}:${row.id}`));
    for (const row of jRows) keys.add(`j:${row.id}`);
    if (tableExists(db, "guess_charts")) {
      const charts = db
        .query(
          "SELECT id, cover_path, source_submission_type, source_submission_id FROM guess_charts WHERE event_id = ? AND source_submission_type IN ('normal', 'j') AND source_submission_id IS NOT NULL",
        )
        .all(event.id) as Array<{
        id: number;
        cover_path: string;
        source_submission_type: string;
        source_submission_id: number;
      }>;
      const matched = charts.filter((row) => keys.has(`${row.source_submission_type}:${row.source_submission_id}`));
      const ids = matched.map((row) => row.id);
      if (ids.length) {
        const list = ids.join(",");
        if (tableExists(db, "guess_author_guesses")) db.exec(`DELETE FROM guess_author_guesses WHERE chart_id IN (${list})`);
        if (tableExists(db, "guess_comments")) db.exec(`DELETE FROM guess_comments WHERE chart_id IN (${list})`);
        if (tableExists(db, "guess_votes")) db.exec(`DELETE FROM guess_votes WHERE chart_id IN (${list})`);
        db.exec(`DELETE FROM guess_charts WHERE id IN (${list})`);
      }
    }
    for (const key of keys) {
      const [sourceType, sourceId] = key.split(":");
      if (tableExists(db, "import_issues")) {
        db.query("DELETE FROM import_issues WHERE event_id = ? AND source_type = ? AND source_id = ?").run(
          event.id,
          sourceType ?? "",
          Number(sourceId),
        );
      }
    }
    if (submissions.length) {
      db.exec(`DELETE FROM submissions WHERE id IN (${submissions.map((row) => row.id).join(",")})`);
    }
    if (tableExists(db, "j_track_submissions")) {
      db.query("DELETE FROM j_track_submissions WHERE event_id = ?").run(event.id);
    }
    for (const path of [...submissions, ...jRows].map((row) => row.storage_path).filter(Boolean)) {
      try {
        const absolute = resolve(dataDir, path);
        if (absolute.startsWith(dataDir)) {
          Bun.file(absolute);
        }
      } catch {
        // File cleanup is best-effort, matching Alembic 0002.
      }
    }
  }
}

function dropLegacyPhaseColumns(db: Database): void {
  const columns = columnNames(db, "event_settings");
  const legacy = [
    "registration_deadline",
    "submission_deadline",
    "guess_game_open_at",
    "submissions_open",
    "guess_game_visible",
  ];
  if (![...legacy].some((name) => columns.has(name))) return;
  // SQLite cannot drop columns portably on older versions; rebuild is handled by leaving unused columns
  // only when DROP COLUMN is unavailable. Prefer DROP COLUMN when present.
  for (const name of legacy) {
    if (!columns.has(name)) continue;
    try {
      db.exec(`ALTER TABLE event_settings DROP COLUMN ${name}`);
    } catch {
      // Keep going; the application no longer reads these columns.
    }
  }
}

export function ensureMigrationsTable(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    )
  `);
}

export function appliedMigrations(db: Database): Set<string> {
  ensureMigrationsTable(db);
  const rows = db.query("SELECT id FROM schema_migrations").all() as Array<{ id: string }>;
  return new Set(rows.map((row) => row.id));
}

export function alembicRevision(db: Database): string | null {
  if (!tableExists(db, "alembic_version")) return null;
  const row = db.query("SELECT version_num FROM alembic_version").get() as { version_num: string } | null;
  return row?.version_num ?? null;
}

function record(db: Database, id: string): void {
  db.query("INSERT OR IGNORE INTO schema_migrations (id, applied_at) VALUES (?, ?)").run(id, utcNowSqlite());
}

export function migrate(db: Database): string[] {
  ensureMigrationsTable(db);
  const files = listMigrationFiles();
  const applied = appliedMigrations(db);
  const ran: string[] = [];
  const hasUsers = tableExists(db, "users");
  const alembic = alembicRevision(db);

  if (applied.size === 0 && alembic === LATEST_REVISION) {
    for (const file of files) record(db, file.replace(/\.sql$/, ""));
    return files.map((file) => file.replace(/\.sql$/, ""));
  }

  if (applied.size === 0 && hasUsers && tableExists(db, "domain_events") && !alembic) {
    for (const file of files) record(db, file.replace(/\.sql$/, ""));
    return [];
  }

  const alembicOrder = files.map((file) => file.replace(/\.sql$/, ""));
  const alembicAliases: Record<string, string> = {
    "0006_event_phases_swaps_and_submission_metadata": "0006_event_phases_swaps",
  };
  const alembicKey = alembic ? (alembicAliases[alembic] ?? alembic) : null;
  const alembicIndex = alembicKey ? alembicOrder.indexOf(alembicKey) : -1;

  for (const file of files) {
    const id = file.replace(/\.sql$/, "");
    if (applied.has(id)) continue;
    if (alembicIndex >= 0 && alembicOrder.indexOf(id) <= alembicIndex) {
      record(db, id);
      continue;
    }
    if (!hasUsers && id !== "0001_initial") {
      // Empty databases receive the current schema from 0001, matching today's Alembic create_all.
      record(db, id);
      continue;
    }
    const sql = readFileSync(resolve(MIGRATIONS_DIR, file), "utf8");
    db.exec("BEGIN");
    try {
      if (id === "0002_submission_targets") purgeLegacySubmissions(db);
      if (id === "0009_remove_legacy_phase_settings" && columnNames(db, "event_settings").has("submissions_open")) {
        for (const statement of splitSql(sql)) execStatement(db, statement);
        dropLegacyPhaseColumns(db);
      } else if (id !== "0009_remove_legacy_phase_settings") {
        for (const statement of splitSql(sql)) execStatement(db, statement);
      }
      record(db, id);
      db.exec("COMMIT");
      ran.push(id);
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  return ran;
}

export function currentMigration(db: Database): string | null {
  const applied = [...appliedMigrations(db)].sort();
  return applied.at(-1) ?? null;
}

export function checkSchemaCurrent(db: Database): void {
  if (getSettings().sqlitePath === ":memory:") return;
  const current = currentMigration(db);
  if (current !== LATEST_REVISION) {
    throw new Error(
      `database schema is not prepared (current=${current ?? "none"}, expected=${LATEST_REVISION}); run \`bun run db:prepare\` in backend-ts before starting the service`,
    );
  }
}
