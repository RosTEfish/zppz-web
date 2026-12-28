import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { utcNowSqlite } from "../src/core/time.ts";
import { allRows, getRow } from "../src/db/client.ts";
import { prepareDatabase } from "../src/db/prepare.ts";
import { BAN_PARSER_VERSION } from "../src/modules/banlist/service.ts";
import { processNextJob } from "../src/modules/submissions/processing.ts";
import { addSong, call, chartZip, loginAdmin, register, setPhase, setup, teardown, uploadThroughIntent, type App } from "./helpers.ts";

let app: App;
let db: Database;
let dir: string;

beforeEach(async () => {
  ({ app, db, dir } = await setup());
});
afterEach(teardown);

const imports = () => allRows(db, "SELECT id, parser_version, status FROM ban_imports ORDER BY id");

test("a new database gets the bundled Ban list once", async () => {
  expect(imports()).toEqual([{ id: 1, parser_version: BAN_PARSER_VERSION, status: "published" }]);
  // Four titles of the workbook are formatted text.
  expect(getRow(db, "SELECT COUNT(*) AS n FROM ban_entries WHERE artist = 'DJ Gunki' AND song_name NOT LIKE '%object%'")).toEqual({ n: 1 });
  expect(getRow(db, "SELECT COUNT(*) AS n FROM ban_entries WHERE song_name LIKE '%object%'")).toEqual({ n: 0 });
  await prepareDatabase(db);
  expect(imports()).toHaveLength(1);
});

test("an administrator's Ban list stays published", async () => {
  const now = utcNowSqlite();
  db.query("UPDATE ban_imports SET status = 'superseded'").run();
  const add = db.query(
    `INSERT INTO ban_imports (file_name, file_sha256, parser_version, status, entry_count, issue_count, preview_json, published_at, created_at, updated_at)
     VALUES ('custom.xlsx', 'custom', ?1, 'published', 1, 0, '{}', ?2, ?2, ?2)`,
  );
  add.run(BAN_PARSER_VERSION, now);
  await prepareDatabase(db);
  expect(imports().map((row) => row.status)).toEqual(["superseded", "published"]);

  // The bundled workbook was never imported, or only as a draft by older code.
  db.query("UPDATE ban_imports SET parser_version = 1, status = 'draft' WHERE id = 1").run();
  await prepareDatabase(db);
  expect(imports().map((row) => row.status)).toEqual(["draft", "published"]);
  db.query("DELETE FROM ban_imports WHERE id = 1").run();
  await prepareDatabase(db);
  expect(imports()).toEqual([{ id: 2, parser_version: BAN_PARSER_VERSION, status: "published" }]);
});

test("a published bundled list from an older parser is replaced and keeps confirmed aliases", async () => {
  const now = utcNowSqlite();
  const entry = getRow(db, "SELECT * FROM ban_entries ORDER BY id LIMIT 1 OFFSET 3")!;
  db.query(
    `INSERT INTO ban_aliases (entry_id, song_name, artist, normalized_song_name, normalized_artist, source, confirmed_at, created_at, updated_at)
     VALUES (?1, 'Other Name', 'Other Artist', 'othername', 'otherartist', 'manual', ?2, ?2, ?2)`,
  ).run(entry.id as number, now);
  db.query("UPDATE ban_imports SET parser_version = ?").run(BAN_PARSER_VERSION - 1);
  const entries = getRow(db, "SELECT COUNT(*) AS n FROM ban_entries")!.n as number;

  await prepareDatabase(db);
  await prepareDatabase(db);
  expect(imports()).toEqual([
    { id: 1, parser_version: BAN_PARSER_VERSION - 1, status: "superseded" },
    { id: 2, parser_version: BAN_PARSER_VERSION, status: "published" },
  ]);
  expect(getRow(db, "SELECT COUNT(*) AS n FROM ban_entries WHERE import_id = 2")).toEqual({ n: entries });
  expect(allRows(db, "SELECT ban_entries.song_name, confirmed_at FROM ban_aliases JOIN ban_entries ON ban_entries.id = entry_id WHERE import_id = 2")).toEqual([
    { song_name: entry.song_name, confirmed_at: now },
  ]);
  const admin = await loginAdmin(app);
  const check = await call(app, "POST", "/api/v1/banlist/check", { cookie: admin, json: { title: "Other Name", artist: "Other Artist" } });
  expect(await check.json()).toMatchObject({ status: "exact", matches: [{ match_type: "alias", title: entry.song_name }] });
});

test("chart details missing from older events are read from the archives once", async () => {
  const player = await register(app, "player");
  setPhase(db, "registration");
  const song = await addSong(app, player, "Normal");
  const event = getRow(db, "SELECT id FROM events WHERE is_current = 1")!.id as number;
  db.query("INSERT INTO draw_assignments (event_id, assigned_to_id, song_id, status, draw_kind, created_at, updated_at) VALUES (?1, (SELECT id FROM users WHERE user_code = 'player'), ?2, 'active', 'initial', ?3, ?3)").run(event, song, utcNowSqlite());
  setPhase(db, "submission_1");
  await uploadThroughIntent(app, player, await chartZip("Normal"), { song_id: song });
  expect(await processNextJob()).toBe(true);
  const charts = () => allRows(db, "SELECT id, designer FROM guess_charts");
  const version = () => getRow(db, "SELECT guess_chart_metadata_version AS version FROM event_settings")!.version;
  const original = charts();
  expect(original).toHaveLength(1);
  expect(original[0]!.designer).toBe("D=signer");

  db.exec("UPDATE guess_charts SET designer = ''; UPDATE event_settings SET guess_chart_metadata_version = 0");
  db.exec("CREATE TRIGGER fail_write BEFORE UPDATE ON guess_charts BEGIN SELECT RAISE(ABORT, 'simulated failure'); END");
  const error = spyOn(console, "error").mockImplementation(() => {});
  await prepareDatabase(db);
  expect(error.mock.calls.map((args) => args[0])).toEqual([`Guess chart backfill failed for event ${event}; the next deployment retries it`]);
  error.mockRestore();
  expect(version()).toBe(0);

  db.exec("DROP TRIGGER fail_write");
  await prepareDatabase(db);
  expect(charts()).toEqual(original);
  expect(version()).toBe(1);

  db.exec("UPDATE guess_charts SET designer = 'Edited'");
  await prepareDatabase(db);
  expect(charts()[0]!.designer).toBe("Edited");
});

test("the permissions file ignores unknown identities and names the file when it is not JSON", async () => {
  const file = join(dir, "permissions.json");
  const player = () => getRow(db, "SELECT identity, display_name FROM users WHERE user_code = 'player'");
  await register(app, "player");
  writeFileSync(file, JSON.stringify({ users: [{ user_code: "player", identity: "owner", display_name: "Named" }] }));
  await prepareDatabase(db);
  expect(player()).toEqual({ identity: "participant", display_name: "Named" });
  writeFileSync(file, JSON.stringify({ users: [{ user_code: "player", identity: "audience" }] }));
  await prepareDatabase(db);
  expect(player()).toEqual({ identity: "audience", display_name: "Named" });
  writeFileSync(file, "{ users: ");
  expect(prepareDatabase(db)).rejects.toThrow("permissions.json 格式错误");
});
