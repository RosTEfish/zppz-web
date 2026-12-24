import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/db/client.ts";
import { LATEST_REVISION, migrate } from "../src/db/migrate.ts";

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
});
