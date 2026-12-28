import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { allRows, getRow } from "../src/db/client.ts";
import { formatSqliteUtc } from "../src/core/time.ts";
import { call, loginAdmin, register, setPhase, setup, teardown, type App } from "./helpers.ts";

let app: App;
let db: Database;
let admin: string;
let player: string;
let other: string;

beforeEach(async () => {
  ({ app, db } = await setup());
  admin = await loginAdmin(app);
  player = await register(app, "player");
  other = await register(app, "other");
  db.query("UPDATE event_settings SET participant_song_limit = 0, audience_song_limit = 0, draw_songs_per_participant = 1").run();
});
afterEach(teardown);

const CODES = ["admin", "player", "other"];
const userId = (code: string) => Number(getRow(db, "SELECT id FROM users WHERE user_code = ?", code)!.id);
const eventId = () => Number(getRow(db, "SELECT id FROM events WHERE is_current = 1")!.id);
const inHours = (hours: number) => formatSqliteUtc(new Date(Date.now() + hours * 3600_000));
const active = (code?: string) =>
  allRows(db, "SELECT * FROM draw_assignments WHERE status = 'active' AND (?1 IS NULL OR assigned_to_id = ?1) ORDER BY id", code ? userId(code) : null);
const statuses = () => Object.fromEntries(allRows(db, "SELECT status, COUNT(*) AS n FROM draw_assignments GROUP BY status").map((row) => [row.status, row.n]));

function addSongs(code: string, types: string): number[] {
  return [...types].map((type, index) =>
    Number(
      getRow(
        db,
        "INSERT INTO songs (event_id, submitted_by_id, song_name, artist, song_type, remark, created_at, updated_at) VALUES (?, ?, ?, 'Artist', ?, '', '2026-01-01 00:00:00', '2026-01-01 00:00:00') RETURNING id",
        eventId(),
        userId(code),
        `${code} ${type}${index}`,
        type,
      )!.id,
    ),
  );
}

function addPhase(phase: string, start: number, end: number): void {
  db.query("INSERT INTO event_phases (event_id, phase, starts_at, ends_at, created_at, updated_at) VALUES (?, ?, ?, ?, '2026-01-01', '2026-01-01')").run(eventId(), phase, inHours(start), inHours(end));
}

function setSchedule(...phases: Array<[string, number, number]>): void {
  db.query("DELETE FROM event_phases").run();
  db.query("UPDATE event_settings SET phase_mode = 'auto', manual_phase = NULL").run();
  for (const phase of phases) addPhase(...phase);
}

function assign(code: string, songId: number): number {
  return Number(
    getRow(
      db,
      "INSERT INTO draw_assignments (event_id, assigned_to_id, song_id, status, draw_kind, created_at, updated_at) VALUES (?, ?, ?, 'active', 'initial', '2026-01-01 00:00:00', '2026-01-01 00:00:00') RETURNING id",
      eventId(),
      userId(code),
      songId,
    )!.id,
  );
}

function submit(code: string, songId: number): void {
  db.query(
    `INSERT INTO submissions (event_id, user_id, source_song_id, source_kind, track, file_name, storage_path, public_package_status, public_package_message, file_size, review_status, review_note, created_at, updated_at)
     VALUES (?, ?, ?, 'assigned', 'normal', 'chart.zip', 'uploads/chart.zip', 'ready', '', 1, 'approved', '', '2026-01-01', '2026-01-01')`,
  ).run(eventId(), userId(code), songId);
}

const results = (cookie: string) => call(app, "GET", "/api/v1/draw/results", { cookie });
const redraw = () => call(app, "POST", "/api/v1/admin/draw", { cookie: admin });
const roll = (cookie: string, assignment_ids: unknown[], mode?: string) => call(app, "POST", "/api/v1/swap/me/roll", { cookie, json: { assignment_ids, ...(mode ? { mode } : {}) } });
const swap = async (cookie: string) => (await (await call(app, "GET", "/api/v1/swap/me", { cookie })).json()) as any;

async function expectError(response: Response, status: number, message: string): Promise<void> {
  expect([response.status, ((await response.json()) as { detail: unknown }).detail]).toEqual([status, expect.stringContaining(message)]);
}

describe("global draw", () => {
  test("every active account must fill the song pool first", async () => {
    await register(app, "viewer", "audience");
    db.query("UPDATE event_settings SET participant_song_limit = 2, audience_song_limit = 1").run();
    setPhase(db, "submission_1");
    addSongs("admin", "A");
    addSongs("player", "AB");
    addSongs("other", "AB");

    for (const response of [await redraw(), await results(player), await call(app, "GET", "/api/v1/submissions/targets", { cookie: player })]) {
      expect(response.status).toBe(409);
      expect(((await response.json()) as { detail: string }).detail).toBe("以下账号尚未投满曲池：admin（1/2）、viewer（0/1）");
    }
    expect(active()).toEqual([]);

    addSongs("admin", "B");
    addSongs("viewer", "C");
    expect((await redraw()).status).toBe(200);

    // A later shortfall refuses a redraw and keeps the allocation.
    const before = active();
    db.query("UPDATE event_settings SET participant_song_limit = 3").run();
    await expectError(await redraw(), 409, "尚未投满曲池");
    expect(active()).toEqual(before);
  });

  test("the first read in a submission phase allocates once, without own or repeated songs", async () => {
    const cookies = [player, other];
    for (let index = 0; index < 8; index += 1) cookies.push(await register(app, `extra${index}`));
    for (const { user_code } of allRows(db, "SELECT user_code FROM users")) addSongs(String(user_code), "AB");

    setPhase(db, "registration");
    expect(await (await results(player)).json()).toEqual([]);
    setPhase(db, "submission_1");
    const seen = new Map<string, unknown>();
    for (const cookie of [...cookies, ...cookies]) {
      const body = (await (await results(cookie)).json()) as Array<Record<string, any>>;
      expect(body.length).toBe(1);
      expect(seen.get(cookie) ?? body).toEqual(body);
      seen.set(cookie, body);
    }
    const rows = allRows(db, "SELECT a.*, s.submitted_by_id FROM draw_assignments a JOIN songs s ON s.id = a.song_id");
    expect(rows.length).toBe(11);
    expect(new Set(rows.map((row) => row.song_id)).size).toBe(11);
    expect(rows.every((row) => row.submitted_by_id !== row.assigned_to_id)).toBe(true);
    expect(getRow(db, "SELECT COUNT(*) AS n FROM domain_events WHERE topic = 'draw.reveal'")!.n).toBe(1);
  });

  test("each participant gets A, B and C songs when the pool allows it", async () => {
    db.query("UPDATE event_settings SET draw_songs_per_participant = 3").run();
    for (const code of CODES) addSongs(code, "ABC");
    setPhase(db, "submission_1");
    const response = await redraw();
    expect(response.status).toBe(200);
    const rows = (await response.json()) as Array<{ assigned_to: { user_code: string }; song: { song_type: string } }>;
    for (const code of CODES) {
      const types = rows.filter((row) => row.assigned_to.user_code === code).map((row) => row.song.song_type);
      expect(types.sort()).toEqual(["A", "B", "C"]);
    }
  });

  test("a partial allocation is repaired and its rows stay as history", async () => {
    const [adminSong, playerSong, otherSong] = CODES.flatMap((code) => addSongs(code, "A"));
    const kept = [assign("admin", playerSong!), assign("other", adminSong!)];
    expect(otherSong).toBeGreaterThan(0);
    setPhase(db, "submission_1");

    const response = await results(player);
    expect(response.status).toBe(200);
    expect(((await response.json()) as unknown[]).length).toBe(1);
    expect(statuses()).toEqual({ active: 3, returned: 2 });
    expect(allRows(db, "SELECT id FROM draw_assignments WHERE status = 'returned' ORDER BY id").map((row) => row.id)).toEqual(kept);
  });

  test("a partial allocation that cannot be repaired is kept", async () => {
    const songs = addSongs("player", "AA");
    const partial = [assign("admin", songs[0]!), assign("other", songs[1]!)];
    setPhase(db, "submission_1");
    await expectError(await results(player), 409, "曲池曲目数量不足");
    expect(active().map((row) => row.id)).toEqual(partial);
  });

  test("songs returned in the swap phases are not treated as a partial allocation", async () => {
    for (const code of CODES) addSongs(code, "AB");
    setPhase(db, "submission_1");
    await results(player);
    addPhase("submission_2", -1, 1);
    for (const phase of ["submission_2", "submission_buffer"]) {
      setPhase(db, phase);
      db.query("UPDATE draw_assignments SET status = 'returned' WHERE id = (SELECT MIN(id) FROM draw_assignments WHERE status = 'active')").run();
      const before = active();
      expect((await results(player)).status).toBe(200);
      expect((await call(app, "GET", "/api/v1/swap/me", { cookie: player })).status).toBe(200);
      expect(active()).toEqual(before);
    }
  });

  test("an administrator can redraw until someone submits", async () => {
    for (const code of CODES) addSongs(code, "AB");
    setPhase(db, "submission_1");
    expect((await redraw()).status).toBe(200);
    expect((await redraw()).status).toBe(200);
    expect(statuses()).toEqual({ active: 3, returned: 3 });

    const before = active();
    submit("player", Number(active("player")[0]!.song_id));
    await expectError(await redraw(), 409, "已有投稿，不能重新全局分配");
    expect(active()).toEqual(before);
    const stats = await (await call(app, "GET", "/api/v1/admin/draw/stats", { cookie: admin })).json();
    expect(stats).toEqual({ assignments: 3, assigned_users: 3, has_submission: true, can_redraw: false });

    // Submissions also stop the automatic repair.
    db.query("UPDATE draw_assignments SET status = 'returned' WHERE assigned_to_id = ?").run(userId("other"));
    expect(await (await results(other)).json()).toEqual([]);
  });

  test("a schedule without a guess phase", async () => {
    for (const code of CODES) addSongs(code, "AB");

    setSchedule(["registration", -5, 1], ["submission_1", 2, 5]);
    await expectError(await redraw(), 409, "仅允许在投稿阶段开始后执行");

    // Between two phases the draw is allowed as long as a later phase is scheduled.
    setSchedule(["registration", -5, -1], ["submission_1", 1, 5]);
    expect((await redraw()).status).toBe(200);
    setSchedule(["registration", -5, -4], ["submission_1", -3, -1]);
    await expectError(await redraw(), 409, "仅允许在投稿阶段开始后执行");
    setSchedule(["registration", -5, -1], ["submission_1", 1, 3], ["guess", -1, 5]);
    await expectError(await redraw(), 409, "仅允许在投稿阶段开始后执行");

    // Once submissions open, nobody has to start it.
    db.query("DELETE FROM draw_assignments").run();
    setSchedule(["registration", -5, -1], ["submission_1", -1, 5]);
    expect(((await (await results(player)).json()) as unknown[]).length).toBe(1);
    expect(active().length).toBe(3);
  });

  test("an empty pool, an impossible pool and personal draws are refused", async () => {
    setPhase(db, "submission_1");
    await expectError(await results(player), 400, "曲池为空");
    addSongs("player", "AAA");
    await expectError(await redraw(), 409, "排除自投曲目后无法完成全局分配");
    expect(active()).toEqual([]);
    expect((await call(app, "POST", "/api/v1/draw/me", { cookie: player })).status).toBe(410);
    expect((await call(app, "POST", "/api/v1/admin/draw", { cookie: player })).status).toBe(403);
  });
});

describe("swaps", () => {
  /** Each account holds a song of the next one. Returns the assignment ids per account. */
  function allocate(perUser = 1, free = 0): Record<string, number[]> {
    db.query("UPDATE event_settings SET draw_songs_per_participant = ?").run(perUser);
    const songs = CODES.map((code) => addSongs(code, "A".repeat(perUser)));
    addSongs("admin", "B".repeat(free));
    return Object.fromEntries(CODES.map((code, index) => [code, songs[(index + 1) % CODES.length]!.map((song) => assign(code, song))]));
  }

  function openSwaps(phase = "submission_2"): void {
    addPhase("submission_2", -2, 1);
    setPhase(db, phase);
  }

  test("repeated rolls never return an own, occupied or earlier song", async () => {
    const mine = allocate(2, 6).player!;
    openSwaps();
    const returned: number[] = [];
    let ids = mine;
    for (let round = 1; round <= 3; round += 1) {
      const before = active("player").map((row) => Number(row.song_id));
      returned.push(...before);
      const response = await roll(player, ids);
      expect(response.status).toBe(200);
      const body = (await response.json()) as any;
      const songs = body.assignments.map((row: any) => row.song.id);
      expect(songs.length).toBe(2);
      expect(songs.filter((song: number) => returned.includes(song))).toEqual([]);
      expect(body.last_roll.items.map((item: any) => item.original.song.id).sort()).toEqual([...before].sort());
      expect(body.last_roll.items.map((item: any) => item.replacement.song.id).sort()).toEqual([...songs].sort());
      expect(body.round.roll_count).toBe(round);
      ids = body.assignments.map((row: any) => row.id);
    }
    const songs = active().map((row) => row.song_id);
    expect(new Set(songs).size).toBe(songs.length);
    expect(getRow(db, "SELECT COUNT(*) AS n FROM draw_assignments a JOIN songs s ON s.id = a.song_id WHERE s.submitted_by_id = a.assigned_to_id")!.n).toBe(0);
    expect(getRow(db, "SELECT COUNT(*) AS n FROM swap_rounds")!.n).toBe(1);

    const before = active();
    await expectError(await roll(player, ids), 409, "没有足够的新曲目");
    expect(active()).toEqual(before);
  });

  test("returning songs without a replacement needs no free songs", async () => {
    const mine = allocate(2).player!;
    openSwaps();
    const body = (await (await roll(player, mine.slice(0, 1), "return_only")).json()) as any;
    expect(body.assignments.map((row: any) => row.id)).toEqual(mine.slice(1));
    expect(body.last_roll.items[0].replacement).toBeNull();
    expect(getRow(db, "SELECT COUNT(*) AS n FROM swap_excluded_songs WHERE user_id = ?", userId("player"))!.n).toBe(1);
    // The songs stay returned: the next read must not allocate again.
    expect((await swap(player)).assignments.length).toBe(1);
  });

  test("a returned song can go to another participant", async () => {
    // "player" holds a song of "other"; "admin" may receive it.
    const held = allocate();
    openSwaps();
    const song = Number(active("player")[0]!.song_id);
    expect((await roll(player, held.player!, "return_only")).status).toBe(200);
    const body = (await (await roll(admin, held.admin!)).json()) as any;
    expect(body.assignments.map((row: any) => row.song.id)).toEqual([song]);
  });

  test("a submitted song cannot be swapped", async () => {
    const mine = allocate(1, 2).player!;
    openSwaps();
    submit("player", Number(active("player")[0]!.song_id));
    const [row] = (await swap(player)).assignments;
    expect([row.can_swap, row.has_submission]).toEqual([false, true]);
    await expectError(await roll(player, mine), 409, "已投稿曲目不能换曲");
    expect(active("player").map((item) => item.id)).toEqual(mine);
  });

  test("songs of another participant, stale songs and bad requests are refused", async () => {
    const held = allocate(1, 4);
    openSwaps();
    await expectError(await roll(player, held.other!), 409, "部分曲目已失效");
    expect((await roll(player, held.player!)).status).toBe(200);
    await expectError(await roll(player, held.player!), 409, "部分曲目已失效");
    const [current] = active("player");
    for (const response of [await roll(player, []), await roll(player, [current!.id, current!.id]), await roll(player, [current!.id], "keep")]) expect(response.status).toBe(422);
    const viewer = await register(app, "viewer", "audience");
    await call(app, "GET", "/api/v1/auth/me", { cookie: viewer });
    db.query("UPDATE users SET identity = 'audience' WHERE user_code = 'viewer'").run();
    await expectError(await roll(viewer, [current!.id]), 403, "只有参赛者可以换曲");
    expect(active("player")).toEqual([current!]);
  });

  test("swaps close with the phase and with the scheduled window", async () => {
    const mine = allocate(1, 2).player!;
    setPhase(db, "submission_1");
    await expectError(await roll(player, mine), 409, "当前不在 Stage2 换曲时间");
    setPhase(db, "submission_2");
    await expectError(await roll(player, mine), 409, "尚未配置 Stage2 时间");

    // The phase was forced by hand after its scheduled end.
    addPhase("submission_2", -3, -1);
    await expectError(await roll(player, mine), 409, "Stage2 换曲时间已结束");
    expect(getRow(db, "SELECT COUNT(*) AS n FROM swap_rounds")!.n).toBe(0);

    // The buffer phase extends the window.
    addPhase("submission_buffer", -1, 2);
    const end = String(getRow(db, "SELECT ends_at FROM event_phases WHERE phase = 'submission_buffer'")!.ends_at);
    setPhase(db, "submission_buffer");
    const body = (await (await roll(player, mine)).json()) as any;
    expect(body.is_open).toBe(true);
    expect(body.round.ends_at).toBe(end.replace(" ", "T"));
  });

  test("the audit lists every roll and the old request endpoints stay closed", async () => {
    const held = allocate(1, 4);
    openSwaps();
    await roll(player, held.player!);
    await roll(other, held.other!, "return_only");
    const audit = (await (await call(app, "GET", "/api/v1/admin/swap/audit", { cookie: admin })).json()) as any;
    expect(audit.round.roll_count).toBe(2);
    expect(audit.requests.map((request: any) => [request.user.user_code, request.items.length, request.items[0].replacement !== null])).toEqual([
      ["other", 1, false],
      ["player", 1, true],
    ]);
    expect((await call(app, "GET", "/api/v1/admin/swap/audit", { cookie: player })).status).toBe(403);

    expect((await call(app, "PUT", "/api/v1/swap/me", { cookie: player, json: { assignment_ids: held.player } })).status).toBe(410);
    expect((await call(app, "DELETE", "/api/v1/swap/me", { cookie: player })).status).toBe(410);
    for (const path of ["validate", "finalize", "requests/1/reject"]) expect((await call(app, "POST", `/api/v1/admin/swap/${path}`, { cookie: admin })).status).toBe(410);
  });
});
