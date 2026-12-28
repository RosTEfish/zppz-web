import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { utcNowSqlite } from "../src/core/time.ts";
import { allRows, getRow } from "../src/db/client.ts";
import { processNextJob } from "../src/modules/submissions/processing.ts";
import { addSong, call, chartZip, loginAdmin, register, setPhase, setup, teardown, uploadThroughIntent, useFakeR2, type App, type FakeObjectStore } from "./helpers.ts";

let app: App;
let db: Database;
let dir: string;
let admin: string;
let players: string[];

beforeEach(async () => {
  ({ app, db, dir } = await setup());
  admin = await loginAdmin(app);
  players = [await register(app, "p1"), await register(app, "p2")];
  db.query("UPDATE users SET identity = 'audience' WHERE user_code = 'admin'").run();
  setPhase(db, "registration");
  for (const player of players) for (let index = 1; index <= 3; index += 1) await addSong(app, player, `Song ${index}`);
});
afterEach(teardown);

const eventId = () => Number(getRow(db, "SELECT id FROM events WHERE is_current = 1")!.id);
const userId = (code: string) => Number(getRow(db, "SELECT id FROM users WHERE user_code = ?", code)!.id);

function contents(): Record<string, unknown[]> {
  const tables = allRows(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").map((row) => String(row.name));
  return Object.fromEntries(tables.map((table) => [table, allRows(db, `SELECT * FROM "${table}"`)]));
}

/** Make the last write of an action fail, then expect that none of its earlier writes were kept. */
async function expectRollback(failing: { on: "INSERT" | "DELETE"; table: string }, send: () => Promise<Response>): Promise<void> {
  db.exec(`CREATE TRIGGER fail_write BEFORE ${failing.on} ON ${failing.table} BEGIN SELECT RAISE(ABORT, 'simulated failure'); END`);
  const before = contents();
  const failed = await send();
  expect(failed.status).toBeGreaterThanOrEqual(400);
  expect(contents()).toEqual(before);
  db.exec("DROP TRIGGER fail_write");
  const retried = await send();
  expect([200, 201]).toContain(retried.status);
}

function addChart(): number {
  const now = utcNowSqlite();
  return Number(
    getRow(
      db,
      `INSERT INTO guess_charts (event_id, title, author, designer, level, lane, guess_group_key, source_submission_type, source_level_slot, storage_path, cover_path, is_self_selected, plays, created_at, updated_at)
       VALUES (?, 'Chart', 'Artist', 'Designer', '13', 'admin', 'chart||Artist', 'admin', '4', '', '', 0, 0, ?, ?) RETURNING id`,
      eventId(),
      now,
      now,
    )!.id,
  );
}

const domainEvent = { on: "INSERT", table: "domain_events" } as const;

describe("a failed write leaves nothing behind", () => {
  test("accounts", async () => {
    await expectRollback({ on: "INSERT", table: "user_sessions" }, () =>
      call(app, "POST", "/api/v1/auth/register", { json: { user_code: "p3", qq_id: "10001", password: "secret1", identity: "participant" } }),
    );
    await expectRollback({ on: "INSERT", table: "user_roles" }, () => call(app, "PUT", "/api/v1/auth/me", { cookie: players[0], json: { display_name: "New name", identity: "audience" } }));
    await expectRollback({ on: "INSERT", table: "user_roles" }, () =>
      call(app, "PUT", `/api/v1/admin/users/${userId("p1")}`, { cookie: admin, json: { roles: ["pool_editor"], identity: "participant", display_name: "Renamed", is_active: true } }),
    );
    await call(app, "POST", "/api/v1/auth/login", { json: { user_code: "p1", password: "secret1" } });
    await expectRollback({ on: "DELETE", table: "user_sessions" }, () => call(app, "POST", "/api/v1/admin/users/reset-password", { cookie: admin, json: { user_id: userId("p1"), new_password: "secret2" } }));
  });

  test("event settings and phases", async () => {
    await expectRollback(domainEvent, () =>
      call(app, "PUT", "/api/v1/admin/events/current", {
        cookie: admin,
        json: {
          name: "Renamed",
          participant_song_limit: 4,
          audience_song_limit: 4,
          draw_songs_per_participant: 2,
          true_love_vote_limit_below_14: 1,
          true_love_vote_limit_at_least_14: 1,
          funny_vote_limit: 1,
        },
      }),
    );
    const phases = { phase_mode: "auto", phases: [{ phase: "registration", starts_at: "2026-01-01T00:00:00Z", ends_at: "2027-06-01T00:00:00Z" }] };
    expect((await call(app, "PUT", "/api/v1/admin/event/phases", { cookie: admin, json: phases })).status).toBe(200);
    await expectRollback(domainEvent, () => call(app, "PUT", "/api/v1/admin/event/phases", { cookie: admin, json: { ...phases, phase_mode: "manual", manual_phase: "guess" } }));
  });

  test("votes, comments and chart edits", async () => {
    const chart = addChart();
    setPhase(db, "guess");
    const cookie = players[0];
    await expectRollback(domainEvent, () => call(app, "POST", "/api/v1/guess-game/vote", { cookie, json: { chart_id: chart, vote_type: "love" } }));
    await expectRollback(domainEvent, () => call(app, "POST", `/api/v1/guess-game/charts/${chart}/comments`, { cookie, json: { content: "Nice" } }));
    await expectRollback(domainEvent, () => call(app, "PUT", `/api/v1/admin/guess-game/charts/${chart}`, { cookie: admin, json: { title: "Edited" } }));
  });

  test("Ban list imports", async () => {
    const directory = join(import.meta.dir, "..", "..", "banlist");
    const file = readFileSync(join(directory, readdirSync(directory).find((name) => name.endsWith(".xlsx"))!));
    db.exec("DELETE FROM ban_entries; DELETE FROM ban_imports;");
    await expectRollback({ on: "INSERT", table: "ban_entries" }, () => {
      const form = new FormData();
      form.set("file", new File([new Uint8Array(file)], "ban.xlsx"));
      return call(app, "POST", "/api/v1/admin/banlist/import", { cookie: admin, body: form });
    });
  });

  test("draws and swaps", async () => {
    db.query("UPDATE event_settings SET participant_song_limit = 0, audience_song_limit = 0").run();
    setPhase(db, "submission_1");
    await expectRollback(domainEvent, () => call(app, "POST", "/api/v1/admin/draw", { cookie: admin }));

    // A redraw that cannot be completed keeps the allocation the players already have.
    const active = () => allRows(db, "SELECT id, assigned_to_id, song_id FROM draw_assignments WHERE status = 'active' ORDER BY id");
    const allocation = active();
    expect(allocation.length).toBe(2);
    db.query("UPDATE event_settings SET draw_songs_per_participant = 5").run();
    expect((await call(app, "POST", "/api/v1/admin/draw", { cookie: admin })).status).toBe(409);
    expect(active()).toEqual(allocation);

    db.query("UPDATE event_settings SET draw_songs_per_participant = 1").run();
    const now = utcNowSqlite();
    db.query("INSERT INTO event_phases (event_id, phase, starts_at, ends_at, created_at, updated_at) VALUES (?, 'submission_2', '2026-01-01 00:00:00', '2099-01-01 00:00:00', ?, ?)").run(eventId(), now, now);
    setPhase(db, "submission_2");
    const mine = allocation.find((row) => row.assigned_to_id === userId("p1"))!;
    await expectRollback(domainEvent, () => call(app, "POST", "/api/v1/swap/me/roll", { cookie: players[0], json: { assignment_ids: [mine.id] } }));
    expect(active().map((row) => row.id)).not.toContain(mine.id);
  });
});

describe("stored files", () => {
  let store: FakeObjectStore;

  async function submitChart(): Promise<number> {
    store = useFakeR2();
    const song = Number(getRow(db, "SELECT id FROM songs WHERE submitted_by_id = ? LIMIT 1", userId("p1"))!.id);
    setPhase(db, "submission_1");
    await uploadThroughIntent(app, players[0]!, await chartZip("Chart"), { song_id: song }, store);
    expect(await processNextJob()).toBe(true);
    return Number(getRow(db, "SELECT id FROM submissions")!.id);
  }

  test("a failed reset keeps every file, a successful one deletes them and tells clients to refetch", async () => {
    await submitChart();
    const covers = () => readdirSync(join(dir, "assets", "guess-covers"));
    const files = [...store.objects.keys()].sort();
    expect(covers().length).toBeGreaterThan(0);
    expect(files.length).toBeGreaterThan(3);
    db.exec("CREATE TRIGGER fail_write BEFORE INSERT ON domain_events BEGIN SELECT RAISE(ABORT, 'simulated failure'); END");
    const before = contents();
    const reset = () => call(app, "POST", "/api/v1/admin/reset", { cookie: admin, json: { confirmation: "清除全部数据" } });
    expect((await reset()).status).toBe(500);
    expect(contents()).toEqual(before);
    expect([...store.objects.keys()].sort()).toEqual(files);
    expect(covers().length).toBeGreaterThan(0);

    db.exec("DROP TRIGGER fail_write");
    expect((await reset()).status).toBe(200);
    expect(covers()).toEqual([]);
    expect(readdirSync(dir).filter((name) => name.startsWith(".reset-quarantine"))).toEqual([]);
    expect(existsSync("assets")).toBe(false);
    expect([...store.objects.keys()]).toEqual([]);
    expect(getRow(db, "SELECT topic FROM domain_events ORDER BY id DESC LIMIT 1")).toEqual({ topic: "contest.updated" });
  });

  test("starting the next event deletes the public packages of the archived one", async () => {
    const submission = await submitChart();
    store.objects.set("events/1/public/old.zip", { data: Buffer.from("zip"), contentType: "application/zip" });
    db.query("UPDATE submissions SET public_storage_path = 'events/1/public/old.zip', public_file_size = 3 WHERE id = ?").run(submission);
    const files = store.objects.size;
    const rotate = () => call(app, "POST", "/api/v1/admin/events/rotate", { cookie: admin, json: { confirmation: "归档并开启新届", name: "Next", slug: "next" } });
    db.exec("CREATE TRIGGER fail_write BEFORE INSERT ON domain_events BEGIN SELECT RAISE(ABORT, 'simulated failure'); END");
    const before = contents();
    expect((await rotate()).status).toBe(500);
    expect(contents()).toEqual(before);
    expect(store.objects.size).toBe(files);

    db.exec("DROP TRIGGER fail_write");
    const response = await rotate();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ current_event: { name: "Next" }, purged_public_packages: 1 });
    expect(store.objects.has("events/1/public/old.zip")).toBe(false);
    expect(store.objects.size).toBe(files - 1);
    expect(getRow(db, "SELECT public_storage_path, public_file_size, public_package_status FROM submissions WHERE id = ?", submission)).toEqual({
      public_storage_path: null,
      public_file_size: null,
      public_package_status: "purged",
    });
  });

  test("deleting an imported chart removes its extracted files", async () => {
    store = useFakeR2();
    const form = new FormData();
    form.set("file", new File([new Uint8Array(await chartZip("Imported"))], "imported.zip"));
    const imported = await call(app, "POST", "/api/v1/admin/guess-game/charts/import", { cookie: admin, body: form });
    expect(imported.status).toBe(200);
    expect(store.objects.size).toBeGreaterThan(3);
    const chart = Number(getRow(db, "SELECT id FROM guess_charts")!.id);
    const remove = () => call(app, "DELETE", `/api/v1/admin/guess-game/charts/${chart}`, { cookie: admin });
    db.exec("CREATE TRIGGER fail_write BEFORE INSERT ON domain_events BEGIN SELECT RAISE(ABORT, 'simulated failure'); END");
    const before = contents();
    expect((await remove()).status).toBe(500);
    expect(contents()).toEqual(before);
    db.exec("DROP TRIGGER fail_write");
    expect((await remove()).status).toBe(200);
    expect([...store.objects.keys()]).toEqual([]);
    expect(getRow(db, "SELECT COUNT(*) AS n FROM storage_deletions")).toEqual({ n: 0 });
  });
});
