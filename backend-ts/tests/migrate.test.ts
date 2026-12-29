import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetSettingsCache } from "../src/core/config.ts";
import { openDatabase } from "../src/db/client.ts";
import { LATEST_REVISION, migrate, purgeLegacySubmissions } from "../src/db/migrate.ts";

describe("sql migrations", () => {
  test("empty database reaches the latest revision and keeps partial unique indexes", () => {
    const dir = mkdtempSync(join(tmpdir(), "zppz-migrate-"));
    const db = openDatabase(join(dir, "app.db"));
    migrate(db);
    const current = db.query("SELECT id FROM schema_migrations ORDER BY id DESC LIMIT 1").get() as { id: string };
    expect(current.id).toBe(LATEST_REVISION);
    const indexes = db
      .query("SELECT name, sql FROM sqlite_master WHERE type='index' AND sql LIKE '%WHERE%'")
      .all() as Array<{ name: string; sql: string }>;
    const byName = Object.fromEntries(indexes.map((row) => [row.name, row.sql]));
    expect(byName.uq_draw_event_active_song).toContain("WHERE status = 'active'");
    expect(byName.uq_submission_event_user_j_track).toContain("WHERE track = 'j'");
    expect(byName.uq_submission_jobs_active_replacement).toContain("replace_submission_id IS NOT NULL");
    expect(byName.uq_submission_jobs_active_song_target).toContain("source_song_id IS NOT NULL");
    db.close();
  });

  test("alembic head records a baseline instead of replaying", () => {
    const dir = mkdtempSync(join(tmpdir(), "zppz-baseline-"));
    const db = openDatabase(join(dir, "app.db"));
    db.exec("CREATE TABLE alembic_version (version_num VARCHAR(32) NOT NULL PRIMARY KEY)");
    db.exec("INSERT INTO alembic_version (version_num) VALUES ('0021_domain_events')");
    db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY)");
    migrate(db);
    const count = db.query("SELECT COUNT(*) AS n FROM schema_migrations").get() as { n: number };
    expect(count.n).toBe(21);
    db.close();
  });

  test("migration SQL errors are not swallowed", () => {
    const dir = mkdtempSync(join(tmpdir(), "zppz-migrate-error-"));
    const db = openDatabase(join(dir, "app.db"));
    db.exec("CREATE TABLE alembic_version (version_num VARCHAR(32) NOT NULL PRIMARY KEY)");
    db.exec("INSERT INTO alembic_version (version_num) VALUES ('0019_submission_has_readme')");
    db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY)");
    db.exec("CREATE TABLE guess_charts (id INTEGER PRIMARY KEY, love_vote_bucket_override TEXT)");
    expect(() => migrate(db)).toThrow(/duplicate column name/);
    const applied = db.query("SELECT id FROM schema_migrations WHERE id = '0020_love_vote_bucket_override'").get();
    expect(applied).toBeNull();
    db.close();
  });

  test("legacy submission purge deletes stored files", () => {
    const dir = mkdtempSync(join(tmpdir(), "zppz-migrate-purge-"));
    const previous = process.env.DATA_DIR;
    process.env.DATA_DIR = dir;
    resetSettingsCache();
    try {
      const db = openDatabase(":memory:");
      db.exec(`
        CREATE TABLE events (id INTEGER PRIMARY KEY, is_current BOOLEAN);
        CREATE TABLE submissions (id INTEGER PRIMARY KEY, event_id INTEGER, storage_path TEXT, track TEXT, source_song_id INTEGER);
        INSERT INTO events (id, is_current) VALUES (1, 1);
      `);
      mkdirSync(join(dir, "uploads"), { recursive: true });
      const stored = join(dir, "uploads", "legacy.zip");
      writeFileSync(stored, "legacy");
      db.query("INSERT INTO submissions (id, event_id, storage_path, track, source_song_id) VALUES (1, 1, 'uploads/legacy.zip', 'normal', NULL)").run();
      purgeLegacySubmissions(db);
      expect(existsSync(stored)).toBe(false);
      expect(db.query("SELECT COUNT(*) AS n FROM submissions").get()).toEqual({ n: 0 });
      db.close();
    } finally {
      if (previous === undefined) delete process.env.DATA_DIR;
      else process.env.DATA_DIR = previous;
      resetSettingsCache();
    }
  });
});
