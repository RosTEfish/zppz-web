import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/db/client.ts";
import { LATEST_REVISION, migrate } from "../src/db/migrate.ts";

describe("historical alembic upgrades", () => {
  test("an older alembic revision applies later SQL files", () => {
    const dir = mkdtempSync(join(tmpdir(), "zppz-alembic-old-"));
    const db = openDatabase(join(dir, "app.db"));
    db.exec("CREATE TABLE alembic_version (version_num VARCHAR(32) NOT NULL PRIMARY KEY)");
    db.exec("INSERT INTO alembic_version (version_num) VALUES ('0020_love_vote_bucket_override')");
    db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY)");
    db.exec("CREATE TABLE events (id INTEGER PRIMARY KEY)");
    migrate(db);
    const current = db.query("SELECT id FROM schema_migrations ORDER BY id DESC LIMIT 1").get() as { id: string };
    expect(current.id).toBe(LATEST_REVISION);
    const events = db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='domain_events'").get() as { name: string } | null;
    expect(events?.name).toBe("domain_events");
    db.close();
  });
});
