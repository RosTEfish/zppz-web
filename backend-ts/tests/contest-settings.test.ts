import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { utcNowSqlite } from "../src/core/time.ts";
import { allRows, getRow } from "../src/db/client.ts";
import { addSong, call, loginAdmin, register, setPhase, setup, teardown, type App } from "./helpers.ts";

let app: App;
let db: Database;
let admin: string;

beforeEach(async () => {
  ({ app, db } = await setup());
  admin = await loginAdmin(app);
});
afterEach(teardown);

type Window = { phase: string; starts_at: string; ends_at: string };
const window = (phase: string, starts_at: string, ends_at: string): Window => ({ phase, starts_at, ends_at });
const savePhases = (phases: Window[], extra: Record<string, unknown> = {}) => call(app, "PUT", "/api/v1/admin/event/phases", { cookie: admin, json: { phase_mode: "auto", manual_phase: null, phases, ...extra } });
const storedPhases = () => allRows(db, "SELECT id, phase, starts_at, ends_at FROM event_phases ORDER BY starts_at");
const topics = () => allRows(db, "SELECT topic FROM domain_events ORDER BY id").map((row) => row.topic);

const SCHEDULE = [
  window("registration", "2030-01-01T00:00:00Z", "2030-01-02T00:00:00Z"),
  window("submission_1", "2030-01-02T00:00:00Z", "2030-01-03T00:00:00Z"),
  window("submission_2", "2030-01-03T00:00:00Z", "2030-01-04T00:00:00Z"),
  window("submission_buffer", "2030-01-04T00:00:00Z", "2030-01-05T00:00:00Z"),
];

test("a phase schedule is stored in UTC and existing phases keep their rows", async () => {
  const saved = await savePhases([
    window("submission_1", "2030-01-02T08:00:00+08:00", "2030-01-03T00:00:00.500Z"),
    window("registration", "2030-01-01T00:00:00", "2030-01-02T00:00:00Z"),
  ]);
  expect(saved.status).toBe(200);
  expect(((await saved.json()) as { phases: Window[] }).phases.map((row) => [row.phase, row.starts_at])).toEqual([
    ["registration", "2030-01-01T00:00:00Z"],
    ["submission_1", "2030-01-02T00:00:00Z"],
  ]);
  const before = storedPhases();
  expect(before.map((row) => [row.starts_at, row.ends_at])).toEqual([
    ["2030-01-01 00:00:00", "2030-01-02 00:00:00"],
    ["2030-01-02 00:00:00", "2030-01-03 00:00:00.500000"],
  ]);

  expect((await call(app, "PUT", "/api/v1/admin/event/phases", { cookie: admin, json: { phases: SCHEDULE.slice(1) } })).status).toBe(200);
  const after = storedPhases();
  expect(after.map((row) => row.phase)).toEqual(["submission_1", "submission_2", "submission_buffer"]);
  expect(after[0]!.id).toBe(before[1]!.id);
});

test("an invalid phase schedule is rejected and changes nothing", async () => {
  expect((await savePhases(SCHEDULE)).status).toBe(200);
  const before = storedPhases();
  const [registration, submission] = SCHEDULE as [Window, Window];
  const rejected: Array<[Window[], Record<string, unknown>, string]> = [
    [[registration, registration], {}, "Duplicate phase window: registration"],
    [[window("guess", "2030-01-02T00:00:00Z", "2030-01-02T00:00:00Z")], {}, "Invalid time window for phase: guess"],
    [[window("guess", "2030-01-02T00:00:00+08:00", "2030-01-01T10:00:00Z")], {}, "Invalid time window for phase: guess"],
    [[window("guess", "tomorrow", "2030-01-02T00:00:00Z")], {}, "Invalid time window for phase: guess"],
    [[submission, window("registration", "2030-01-01T00:00:00Z", "2030-01-02T00:00:01Z")], {}, "Phase windows overlap: registration and submission_1"],
    [SCHEDULE, { phase_mode: "manual" }, "manual_phase is required in manual mode"],
    [SCHEDULE, { manual_phase: "guess" }, "manual_phase must be null in auto mode"],
  ];
  for (const [phases, extra, detail] of rejected) {
    const response = await savePhases(phases, extra);
    expect({ status: response.status, body: await response.json() }).toEqual({ status: 422, body: { detail } });
  }
  const unknown = await savePhases([{ ...registration, phase: "swap_round_1" }]);
  expect(unknown.status).toBe(422);
  expect(((await unknown.json()) as { detail: Array<Record<string, unknown>> }).detail[0]).toMatchObject({ type: "literal_error", loc: ["body", "phases", 0, "phase"] });
  expect((await savePhases([{ starts_at: registration.starts_at, ends_at: registration.ends_at } as Window])).status).toBe(422);
  expect((await savePhases(SCHEDULE, { phase_mode: "sometimes" })).status).toBe(422);
  expect((await savePhases(SCHEDULE, { phase_mode: "manual", manual_phase: "finals" })).status).toBe(422);
  expect(storedPhases()).toEqual(before);
  expect(getRow(db, "SELECT phase_mode, manual_phase FROM event_settings")).toEqual({ phase_mode: "auto", manual_phase: null });
});

test("a new schedule moves the window of the open swap round only", async () => {
  expect((await savePhases(SCHEDULE)).status).toBe(200);
  const event = getRow(db, "SELECT id FROM events WHERE is_current = 1")!.id;
  const now = utcNowSqlite();
  const addRound = (number: number, status: string) =>
    db
      .query(
        `INSERT INTO swap_rounds (event_id, round_number, starts_at, ends_at, roll_ends_at, round_kind, status, random_seed, created_at, updated_at)
         VALUES (?, ?, '2030-01-03 00:00:00', '2030-01-05 00:00:00', '2030-01-05 00:00:00', 'continuous', ?, '', ?, ?)`,
      )
      .run(event as number, number, status, now, now);
  addRound(1, "finalized");
  addRound(2, "open");
  const rounds = () => allRows(db, "SELECT starts_at, roll_ends_at FROM swap_rounds ORDER BY round_number");
  const original = { starts_at: "2030-01-03 00:00:00", roll_ends_at: "2030-01-05 00:00:00" };

  db.exec("DELETE FROM domain_events");
  expect((await savePhases(SCHEDULE)).status).toBe(200);
  expect(topics()).toEqual(["contest.updated"]);

  const later = [...SCHEDULE.slice(0, 2), window("submission_2", "2030-01-03T06:00:00Z", "2030-01-04T00:00:00Z"), window("submission_buffer", "2030-01-04T00:00:00Z", "2030-01-06T00:00:00Z")];
  expect((await savePhases(later)).status).toBe(200);
  expect(rounds()).toEqual([original, { starts_at: "2030-01-03 06:00:00", roll_ends_at: "2030-01-06 00:00:00" }]);
  expect(topics()).toEqual(["contest.updated", "contest.updated", "swap.updated"]);

  // Without a second submission phase there is no swap window to follow.
  expect((await savePhases([SCHEDULE[0]!, SCHEDULE[3]!])).status).toBe(200);
  expect(rounds()[1]).toEqual({ starts_at: "2030-01-03 06:00:00", roll_ends_at: "2030-01-06 00:00:00" });
});

test("song limits cannot be raised above what accounts submitted while submissions are open", async () => {
  db.query("UPDATE users SET is_active = 0 WHERE user_code != 'admin'").run();
  db.query("UPDATE users SET identity = 'guest' WHERE user_code = 'admin'").run();
  setPhase(db, "registration");
  const player = await register(app, "player");
  const viewer = await register(app, "viewer", "audience");
  await register(app, "visitor", "guest");
  for (const name of ["One", "Two"]) await addSong(app, player, name);
  await addSong(app, viewer, "Three");
  const save = (participant: number, audience: number) =>
    call(app, "PUT", "/api/v1/admin/events/current", {
      cookie: admin,
      json: {
        name: `Event ${participant}`,
        participant_song_limit: participant,
        audience_song_limit: audience,
        draw_songs_per_participant: 1,
        true_love_vote_limit_below_14: 3,
        true_love_vote_limit_at_least_14: 3,
        funny_vote_limit: 3,
      },
    });
  const name = () => getRow(db, "SELECT name FROM events WHERE is_current = 1")!.name;

  expect((await save(5, 3)).status).toBe(200);
  setPhase(db, "guess");
  expect((await save(6, 3)).status).toBe(200);

  setPhase(db, "submission_1");
  const rejected = await save(3, 2);
  expect(rejected.status).toBe(409);
  expect(await rejected.json()).toEqual({ detail: "以下账号尚未投满曲池：player（2/3）、viewer（1/2）" });
  expect(name()).toBe("Event 6");
  // The limits being saved count, not the stored ones.
  expect((await save(2, 1)).status).toBe(200);
  expect(name()).toBe("Event 2");

  const now = utcNowSqlite();
  const addUser = db.query("INSERT INTO users (user_code, qq_id, password_hash, identity, display_name, is_active, created_at, updated_at) VALUES (?, '1', '', 'participant', '', 1, ?, ?)");
  for (let index = 0; index < 10; index += 1) addUser.run(`extra${index}`, now, now);
  setPhase(db, "submission_buffer");
  const many = (await (await save(2, 1)).json()) as { detail: string };
  expect(many.detail).toStartWith("以下账号尚未投满曲池：extra0（0/2）、extra1（0/2）、");
  expect(many.detail).not.toContain(" 等 ");
  expect(((await (await save(3, 1)).json()) as { detail: string }).detail).toEndWith("extra9（0/3） 等 11 人");
});
