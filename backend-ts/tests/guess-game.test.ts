import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { getSettings } from "../src/core/config.ts";
import { utcNowSqlite } from "../src/core/time.ts";
import { getRow } from "../src/db/client.ts";
import { call, loginAdmin, register, setPhase, setup, teardown, type App } from "./helpers.ts";

afterEach(teardown);

const BASE = "/api/v1/guess-game";

function addChart(db: Database, type: string, options: { eventId?: number; submissionId?: number; title?: string; level?: string; designer?: string } = {}): number {
  const now = utcNowSqlite();
  const eventId = options.eventId ?? Number(getRow(db, "SELECT id FROM events WHERE is_current = 1")!.id);
  return Number(
    db
      .query(
        `INSERT INTO guess_charts (event_id, title, author, designer, level, lane, guess_group_key, source_submission_type, source_submission_id, source_level_slot, storage_path, cover_path, is_self_selected, plays, created_at, updated_at)
         VALUES (?, ?, 'Artist', ?, ?, ?, 'same||Artist', ?, ?, '4', '', '', 0, 0, ?, ?)`,
      )
      .run(eventId, options.title ?? "Same", options.designer ?? "Designer", options.level ?? "13", type, type, options.submissionId ?? null, now, now).lastInsertRowid,
  );
}

function addOtherEvent(db: Database): number {
  const now = utcNowSqlite();
  return Number(db.query("INSERT INTO events (name, slug, is_current, created_at, updated_at) VALUES ('Other', 'other', 0, ?, ?)").run(now, now).lastInsertRowid);
}

function userId(db: Database, code: string): number {
  return Number(getRow(db, "SELECT id FROM users WHERE user_code = ?", code)!.id);
}

function addCandidate(db: Database, code: string, displayId: string): number {
  const now = utcNowSqlite();
  const id = userId(db, code);
  db.query("INSERT INTO guess_author_candidates (event_id, user_id, display_id, created_at, updated_at) SELECT id, ?, ?, ?, ? FROM events WHERE is_current = 1").run(id, displayId, now, now);
  return id;
}

async function json(app: App, method: string, path: string, cookie?: string, body?: unknown): Promise<{ status: number; body: any }> {
  const response = await call(app, method, `${BASE}${path}`, { cookie, json: body });
  return { status: response.status, body: await response.json() };
}

const count = (db: Database, table: string) => Number(getRow(db, `SELECT COUNT(*) AS n FROM ${table}`)!.n);

describe("comments and votes", () => {
  test("hidden charts and charts from other events cannot be commented on or voted for", async () => {
    const { app, db } = await setup();
    const cookie = await register(app, "viewer");
    const hidden = addChart(db, "normal");
    const eventId = addOtherEvent(db);
    const others = ["normal", "j", "exhibition"].map((type) => addChart(db, type, { eventId }));

    setPhase(db, "submission_1");
    expect((await json(app, "GET", `/charts/${hidden}/comments`, cookie)).status).toBe(404);
    expect((await json(app, "POST", `/charts/${hidden}/comments`, cookie, { content: "hi" })).status).toBe(404);
    expect((await json(app, "POST", "/vote", cookie, { chart_id: hidden, vote_type: "love" })).status).toBe(409);

    setPhase(db, "guess");
    for (const chart of [...others, 9999]) {
      expect((await json(app, "GET", `/charts/${chart}/comments`)).status).toBe(404);
      expect((await json(app, "POST", `/charts/${chart}/comments`, cookie, { content: "hi" })).status).toBe(404);
      for (const method of ["POST", "DELETE"]) expect((await json(app, method, "/vote", cookie, { chart_id: chart, vote_type: "love" })).status).toBe(404);
    }
    expect(count(db, "guess_comments")).toBe(0);
    expect(count(db, "guess_votes")).toBe(0);
  });

  test("visible charts list the newest comment first", async () => {
    const { app, db } = await setup();
    const cookie = await register(app, "viewer");
    const chart = addChart(db, "normal");
    setPhase(db, "guess");
    const first = await json(app, "POST", `/charts/${chart}/comments`, cookie, { content: "first" });
    expect(first.body).toMatchObject({ content: "first", user: { display_name: "viewer" } });
    await json(app, "POST", `/charts/${chart}/comments`, cookie, { content: "second" });
    expect((await json(app, "GET", `/charts/${chart}/comments`)).body.map((row: { content: string }) => row.content)).toEqual(["second", "first"]);
    expect((await json(app, "POST", `/charts/${chart}/comments`, undefined, { content: "anonymous" })).status).toBe(401);
  });

  test("exhibition charts refuse quality votes but accept comments", async () => {
    const { app, db } = await setup();
    const cookie = await register(app, "viewer");
    const chart = addChart(db, "exhibition");
    setPhase(db, "guess");
    for (const method of ["POST", "DELETE"]) {
      expect(await json(app, method, "/vote", cookie, { chart_id: chart, vote_type: "funny" })).toMatchObject({ status: 403, body: { detail: "场外谱面不支持质量投票" } });
    }
    expect((await json(app, "POST", `/charts/${chart}/comments`, cookie, { content: "nice" })).status).toBe(200);
    expect((await json(app, "GET", `/charts/${chart}`, cookie)).body).toMatchObject({ can_vote: false, can_comment: true, can_author_guess: false });
  });

  test("votes use the quota, and totals stay hidden from visitors", async () => {
    const { app, db } = await setup();
    db.query("UPDATE event_settings SET true_love_vote_limit_below_14 = 1").run();
    const cookie = await register(app, "viewer");
    const [chart, second] = [addChart(db, "normal"), addChart(db, "normal", { title: "Second" })];
    setPhase(db, "guess");

    const voted = await json(app, "POST", "/vote", cookie, { chart_id: chart, vote_type: "love" });
    expect(voted).toMatchObject({ status: 200, body: { my_votes: ["love"], vote_counts: { love: 0, funny: 0 }, love_vote_quota: { below_14: { used: 1, limit: 1, remaining: 0 } } } });
    expect((await json(app, "GET", "/vote-quota", cookie)).body).toEqual(voted.body.love_vote_quota);
    expect((await json(app, "POST", "/vote", cookie, { chart_id: second, vote_type: "love" })).status).toBe(400);

    const detail = (await json(app, "GET", `/charts/${chart}`, cookie)).body;
    const listed = (await json(app, "GET", "/charts", cookie)).body.find((row: { id: number }) => row.id === chart);
    for (const row of [detail, listed]) {
      expect(row).toMatchObject({ love_votes: 0, funny_votes: 0, my_votes: ["love"], designer: "Designer", can_vote: true, can_author_guess: true });
      expect(row).not.toHaveProperty("source_submission_id");
      expect(row).not.toHaveProperty("storage_path");
    }

    const removed = await json(app, "DELETE", "/vote", cookie, { chart_id: chart, vote_type: "love" });
    expect(removed.body).toMatchObject({ my_votes: [], love_vote_quota: { below_14: { used: 0, remaining: 1 } } });
    expect(count(db, "guess_votes")).toBe(0);
  });
});

describe("author guesses", () => {
  test("a guess is saved, returned and shared by every level of one submission", async () => {
    const { app, db } = await setup();
    await register(app, "alice");
    await register(app, "bob");
    const cookie = await register(app, "viewer", "audience");
    const alice = addCandidate(db, "alice", "  ");
    const bob = addCandidate(db, "bob", " B ");
    const [low, high] = [addChart(db, "normal", { submissionId: 7 }), addChart(db, "normal", { submissionId: 7, level: "14" })];
    const sameTitle = addChart(db, "normal", { submissionId: 8 });
    const exhibition = addChart(db, "exhibition", { submissionId: 7 });
    setPhase(db, "guess");
    const candidates = [{ user_id: alice, display_id: "alice" }, { user_id: bob, display_id: "B" }];
    const states = async () => Object.fromEntries((await json(app, "GET", "/designer-guesses", cookie)).body.states.map((row: { chart_id: number; guessed_user_id: number | null }) => [row.chart_id, row.guessed_user_id]));

    expect((await json(app, "GET", `/charts/${low}/author-guess`, cookie)).body).toEqual({ can_guess: true, candidates, my_guess_user_id: null });
    expect((await json(app, "GET", "/designer-guesses", cookie)).body).toMatchObject({ can_guess: true, candidates });

    expect((await json(app, "PUT", `/charts/${high}/author-guess`, cookie, { guessed_user_id: alice })).status).toBe(200);
    expect((await json(app, "GET", `/charts/${low}/designer-guess`, cookie)).body.my_guess_user_id).toBe(alice);
    expect(await states()).toEqual({ [low]: alice, [high]: alice, [sameTitle]: null });

    expect((await json(app, "PUT", `/charts/${low}/designer-guess`, cookie, { guessed_user_id: bob })).status).toBe(200);
    expect(await states()).toEqual({ [low]: bob, [high]: bob, [sameTitle]: null });
    expect(count(db, "guess_author_guesses")).toBe(1);
    expect((await json(app, "GET", `/charts/${exhibition}/author-guess`, cookie)).body).toEqual({ can_guess: false, candidates: [], my_guess_user_id: null });

    expect((await json(app, "DELETE", `/charts/${high}/designer-guess`, cookie)).status).toBe(200);
    expect(await states()).toEqual({ [low]: null, [high]: null, [sameTitle]: null });
  });

  test("invalid targets, charts and phases are refused", async () => {
    const { app, db } = await setup();
    await register(app, "alice");
    await register(app, "gone");
    const cookie = await register(app, "viewer", "audience");
    const alice = addCandidate(db, "alice", "A");
    const inactive = addCandidate(db, "gone", "G");
    const audience = addCandidate(db, "viewer", "V");
    db.query("UPDATE users SET is_active = 0 WHERE id = ?").run(inactive);
    const [normal, j, exhibition] = [addChart(db, "normal"), addChart(db, "j"), addChart(db, "exhibition")];
    const foreign = addChart(db, "j", { eventId: addOtherEvent(db) });
    const put = async (chart: number, target: number) => (await json(app, "PUT", `/charts/${chart}/author-guess`, cookie, { guessed_user_id: target })).status;

    setPhase(db, "guess");
    for (const target of [inactive, audience, 9999]) expect(await put(normal, target)).toBe(400);
    expect(await put(exhibition, alice)).toBe(403);
    expect(await put(foreign, alice)).toBe(404);
    expect((await json(app, "PUT", `/charts/${normal}/author-guess`, undefined, { guessed_user_id: alice })).status).toBe(401);

    setPhase(db, "submission_1");
    expect(await put(normal, alice)).toBe(404);
    expect(await put(j, alice)).toBe(409);
    expect((await json(app, "DELETE", `/charts/${j}/author-guess`, cookie)).status).toBe(409);
    expect((await json(app, "GET", `/charts/${normal}/author-guess`, cookie)).status).toBe(404);
    expect((await json(app, "GET", `/charts/${j}/author-guess`, cookie)).body).toEqual({ can_guess: false, candidates: [], my_guess_user_id: null });
    expect((await json(app, "GET", "/designer-guesses", cookie)).body).toEqual({ can_guess: false, candidates: [], states: [] });
    expect(count(db, "guess_author_guesses")).toBe(0);
  });

  test("logged-out visitors see no candidates", async () => {
    const { app, db } = await setup();
    await register(app, "alice");
    addCandidate(db, "alice", "A");
    const chart = addChart(db, "normal");
    setPhase(db, "guess");
    expect((await json(app, "GET", "/designer-guesses")).body).toEqual({ can_guess: false, candidates: [], states: [] });
    expect((await json(app, "GET", `/charts/${chart}/author-guess`)).body).toEqual({ can_guess: false, candidates: [], my_guess_user_id: null });
  });
});

test("public guess charts include can_preview", async () => {
  const { app, db } = await setup();
  const normal = addChart(db, "normal", { submissionId: 101 });
  const bare = addChart(db, "normal");
  const admin = addChart(db, "admin", { submissionId: 102 });
  const exhibition = addChart(db, "exhibition", { submissionId: 103 });
  setPhase(db, "guess");
  const listed = (await json(app, "GET", "/charts")).body as Array<{ id: number; can_preview: boolean }>;
  const byId = new Map(listed.map((row) => [row.id, row.can_preview]));
  expect(byId.get(normal)).toBe(true);
  expect(byId.get(bare)).toBe(false);
  expect(byId.get(admin)).toBe(true);
  expect(byId.get(exhibition)).toBe(true);
  expect((await json(app, "GET", `/charts/${normal}`)).body.can_preview).toBe(true);
  expect((await json(app, "GET", `/charts/${bare}`)).body.can_preview).toBe(false);
});

test("public guess charts report can_preview false when previews are disabled", async () => {
  const { app, db } = await setup({ PREVIEW_ENABLED: "false" });
  const normal = addChart(db, "normal", { submissionId: 201 });
  setPhase(db, "guess");
  const listed = (await json(app, "GET", "/charts")).body as Array<{ id: number; can_preview: boolean }>;
  expect(listed.find((row) => row.id === normal)?.can_preview).toBe(false);
  expect((await json(app, "GET", `/charts/${normal}`)).body.can_preview).toBe(false);
});

test("admin guess charts include the computed love vote bucket", async () => {
  const { app, db } = await setup();
  const below = addChart(db, "normal", { level: "13", title: "Below" });
  const atLeast = addChart(db, "normal", { level: "14.5", title: "AtLeast" });
  const cookie = await loginAdmin(app);
  const response = await call(app, "GET", "/api/v1/admin/guess-game/charts", { cookie });
  expect(response.status).toBe(200);
  const rows = (await response.json()) as Array<{ id: number; love_vote_bucket_auto: string }>;
  expect(rows.find((row) => row.id === below)?.love_vote_bucket_auto).toBe("below_14");
  expect(rows.find((row) => row.id === atLeast)?.love_vote_bucket_auto).toBe("at_least_14");
});

test("covers of hidden charts and other events are not served", async () => {
  const { app, db } = await setup();
  const dir = join(getSettings().assetsDir, "guess-covers");
  mkdirSync(dir, { recursive: true });
  await sharp({ create: { width: 8, height: 8, channels: 3, background: "#2374d8" } }).toFile(join(dir, "cover.png"));
  const normal = addChart(db, "normal");
  const j = addChart(db, "j");
  const foreign = addChart(db, "j", { eventId: addOtherEvent(db) });
  db.query("UPDATE guess_charts SET cover_path = '/api/v1/assets/guess-covers/cover.png'").run();
  const bare = addChart(db, "j");
  const statuses = async (chart: number) => [(await call(app, "GET", `${BASE}/charts/${chart}/cover`)).status, (await call(app, "GET", `${BASE}/charts/${chart}/cover-thumb`)).status];

  setPhase(db, "submission_1");
  expect(await statuses(normal)).toEqual([404, 404]);
  expect(await statuses(j)).toEqual([200, 200]);
  setPhase(db, "guess");
  expect(await statuses(normal)).toEqual([200, 200]);
  expect(await statuses(foreign)).toEqual([404, 404]);
  expect(await statuses(bare)).toEqual([404, 404]);

  const cover = await call(app, "GET", `${BASE}/charts/${j}/cover`);
  expect(cover.headers.get("content-type")).toBe("image/png");
  const thumb = await call(app, "GET", `${BASE}/charts/${j}/cover-thumb`);
  expect(thumb.headers.get("content-type")).toBe("image/webp");
  const asset = await call(app, "GET", "/api/v1/assets/guess-covers/cover.png");
  expect(asset.headers.get("content-type")).toBe("image/png");
});

test("admin chart updates save every editable field", async () => {
  const { app, db } = await setup();
  const chart = addChart(db, "normal");
  const cookie = await loginAdmin(app);
  const payload = {
    title: "Edited Title",
    author: "Edited Author",
    designer: "Edited Designer",
    level: "14.5",
    lane: "j",
    guess_group_key: "edited-group",
    is_self_selected: true,
    love_vote_bucket_override: "at_least_14" as const,
  };
  const response = await call(app, "PUT", `/api/v1/admin/guess-game/charts/${chart}`, { cookie, json: payload });
  expect(response.status).toBe(200);
  const body = (await response.json()) as Record<string, unknown>;
  expect(body).toMatchObject({ ...payload, love_vote_bucket: "at_least_14", love_vote_bucket_auto: "at_least_14" });
  expect(getRow(db, "SELECT title, author, designer, level, lane, guess_group_key, is_self_selected, love_vote_bucket_override FROM guess_charts WHERE id = ?", chart)).toEqual({
    title: "Edited Title",
    author: "Edited Author",
    designer: "Edited Designer",
    level: "14.5",
    lane: "j",
    guess_group_key: "edited-group",
    is_self_selected: 1,
    love_vote_bucket_override: "at_least_14",
  });

  const partial = await call(app, "PUT", `/api/v1/admin/guess-game/charts/${chart}`, { cookie, json: { title: "Only Title" } });
  expect(partial.status).toBe(200);
  expect(await partial.json()).toMatchObject({ title: "Only Title", lane: "j", is_self_selected: true, love_vote_bucket_override: "at_least_14" });

  const cleared = await call(app, "PUT", `/api/v1/admin/guess-game/charts/${chart}`, { cookie, json: { love_vote_bucket_override: null } });
  expect(cleared.status).toBe(200);
  expect(await cleared.json()).toMatchObject({ love_vote_bucket_override: null, love_vote_bucket: "at_least_14" });
  expect(getRow(db, "SELECT love_vote_bucket_override FROM guess_charts WHERE id = ?", chart)).toEqual({ love_vote_bucket_override: null });
});

test("the author candidate list refuses duplicates and ineligible accounts", async () => {
  const { app, db } = await setup();
  for (const code of ["alice", "bob", "gone"]) await register(app, code);
  await register(app, "viewer", "audience");
  const admin = await loginAdmin(app);
  const [alice, bob, gone, viewer] = ["alice", "bob", "gone", "viewer"].map((code) => userId(db, code)) as [number, number, number, number];
  db.query("UPDATE users SET is_active = 0 WHERE id = ?").run(gone);
  const save = async (rows: unknown[], cookie = admin) => {
    const response = await call(app, "PUT", "/api/v1/admin/guess-game/author-candidates", { cookie, json: { rows } });
    return { status: response.status, detail: ((await response.json()) as { detail?: string }).detail };
  };
  const stored = () => db.query("SELECT user_id, display_id FROM guess_author_candidates ORDER BY user_id").all();

  expect((await save([{ user_id: alice, display_id: " A " }, { user_id: bob }])).status).toBe(200);
  const saved = [{ user_id: alice, display_id: "A" }, { user_id: bob, display_id: "" }];
  expect(stored()).toEqual(saved);

  expect(await save([{ user_id: alice }, { user_id: alice, display_id: "B" }])).toEqual({ status: 400, detail: "谱师展示 ID 配置不能重复" });
  for (const id of [gone, viewer, 9999]) expect(await save([{ user_id: id }])).toEqual({ status: 400, detail: "账号不在当前启用的观众或参赛者中" });
  expect(await save([{ user_id: alice, display_id: "X" }, { user_id: bob, display_id: " X " }])).toEqual({ status: 400, detail: "谱师展示 ID 不能重复" });
  // "bob" is another participant's account name, even though bob is not on this list.
  expect(await save([{ user_id: alice, display_id: "bob" }])).toEqual({ status: 400, detail: "谱师展示 ID 不能重复" });
  expect((await save([], await register(app, "carol"))).status).toBe(403);
  expect(stored()).toEqual(saved);

  expect((await save([])).status).toBe(200);
  expect(stored()).toEqual([]);
});
