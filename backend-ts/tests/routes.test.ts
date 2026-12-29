import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetSettingsCache } from "../src/core/config.ts";
import { closeDb, openDatabase, setDb } from "../src/db/client.ts";
import { prepareDatabase } from "../src/db/prepare.ts";
import { createApp } from "../src/http/app.ts";
import { resetLoginAttempts } from "../src/modules/auth/rateLimit.ts";
import { buildZip } from "../src/modules/storage/downloads.ts";
import { signPreviewToken, parseLocalAssetToken } from "../src/modules/preview/tokens.ts";

async function withApp() {
  const dir = mkdtempSync(join(tmpdir(), "zppz-routes-"));
  process.env.DATA_DIR = dir;
  process.env.DATABASE_URL = `sqlite:///${join(dir, "app.db")}`;
  process.env.ADMIN_SEED_PASSWORD = "change-me-please";
  process.env.ADMIN_SEED_CODE = "admin";
  process.env.SECRET_KEY = "test-secret-key-value";
  process.env.WEBHOOK_SIGNING_MASTER_KEY = "test-webhook-signing-key";
  process.env.SSE_MAX_POLLS = "1";
  resetSettingsCache();
  resetLoginAttempts();
  const db = openDatabase(join(dir, "app.db"));
  setDb(db);
  await prepareDatabase(db);
  return { app: createApp({ skipSchemaCheck: true }), db, dir };
}

afterEach(() => {
  closeDb();
  resetSettingsCache();
});

describe("remaining api routes", () => {
  test("bootstrap, song pool, banlist, sse, and 422 text", async () => {
    const { app } = await withApp();
    const health = await app.handle(new Request("http://localhost/health"));
    expect(health.status).toBe(200);

    const frontend = await app.handle(new Request("http://localhost/openapi.json"));
    expect(frontend.status).toBe(200);
    expect(frontend.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await frontend.text()).toContain("<title>这谱谱这</title>");

    const openapi = await app.handle(new Request("http://localhost/api/v1/openapi.json"));
    expect(openapi.status).toBe(200);
    expect(openapi.headers.get("content-type")).toBe("application/json");
    const spec = (await openapi.json()) as { info: { title: string }; paths: Record<string, unknown> };
    expect(spec.info.title).toBe("ZPPZ-web");
    expect(spec.paths["/api/v1/auth/login"]).toBeTruthy();

    const missing = await app.handle(
      new Request("http://localhost/api/v1/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_code: "bob" }),
      }),
    );
    expect(missing.status).toBe(422);
    const detail = (await missing.json()) as { detail: Array<{ type: string; msg: string; loc: string[] }> };
    expect(detail.detail.map((item) => item.type)).toEqual(["missing", "missing"]);
    expect(detail.detail.map((item) => item.msg)).toEqual(["Field required", "Field required"]);
    expect(detail.detail.map((item) => item.loc)).toEqual([
      ["body", "qq_id"],
      ["body", "password"],
    ]);

    const shortCode = await app.handle(
      new Request("http://localhost/api/v1/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_code: "b", qq_id: "1", password: "123456" }),
      }),
    );
    expect(shortCode.status).toBe(422);
    const shortDetail = (await shortCode.json()) as { detail: Array<{ type: string; msg: string; loc: string[] }> };
    expect(shortDetail.detail[0]).toMatchObject({
      type: "string_too_short",
      loc: ["body", "user_code"],
      msg: "String should have at least 2 characters",
    });

    const login = await app.handle(
      new Request("http://localhost/api/v1/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_code: "admin", password: "change-me-please" }),
      }),
    );
    expect(login.status).toBe(200);
    const cookie = login.headers.get("set-cookie") ?? "";

    const songs = await app.handle(new Request("http://localhost/api/v1/song-pool/me", { headers: { cookie } }));
    expect(songs.status).toBe(200);

    const search = await app.handle(new Request("http://localhost/api/v1/banlist/search?title=test", { headers: { cookie } }));
    expect(search.status).toBe(200);

    const charts = await app.handle(new Request("http://localhost/api/v1/guess-game/charts"));
    expect(charts.status).toBe(200);

    const archive = await app.handle(new Request("http://localhost/api/v1/guess-archive/editions"));
    expect(archive.status).toBe(200);

    const swap = await app.handle(new Request("http://localhost/api/v1/swap/me", { headers: { cookie } }));
    expect([200, 409]).toContain(swap.status);

    const sse = await app.handle(new Request("http://localhost/api/v1/events"));
    expect(sse.status).toBe(200);
    expect(sse.headers.get("content-type")).toContain("text/event-stream");

    const stats = await app.handle(new Request("http://localhost/api/v1/admin/guess-game/stats?scope=all", { headers: { cookie } }));
    expect(stats.status).toBe(200);
    const statsBody = (await stats.json()) as { overview: { charts: number }; chart_stats: unknown[] };
    expect(statsBody.overview.charts).toBe(0);
    expect(Array.isArray(statsBody.chart_stats)).toBe(true);

    const gzip = await app.handle(new Request("http://localhost/api/v1/bootstrap", { headers: { "accept-encoding": "gzip" } }));
    expect(gzip.headers.get("content-encoding")).toBe("gzip");
  });

  test("zip builder and preview tokens round-trip", async () => {
    const zip = await buildZip([{ name: "maidata.txt", data: Buffer.from("&title=demo\n"), stored: false }]);
    expect(zip.subarray(0, 2).toString()).toBe("PK");
    process.env.SECRET_KEY = "test-secret-key-value";
    resetSettingsCache();
    const token = signPreviewToken("preview/maidata.txt", "text/plain", new Date(Date.now() + 60_000));
    expect(parseLocalAssetToken(token)).toEqual({ key: "preview/maidata.txt", mime: "text/plain" });
  });

  test("static assets keep the current server Content-Type", async () => {
    const { app } = await withApp();
    const js = await app.handle(new Request("http://localhost/assets/AdminBanlist-BT97BsK9.js"));
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    const css = await app.handle(new Request("http://localhost/assets/index-Bn66EHaQ.css"));
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toBe("text/css; charset=utf-8");
    const html = await app.handle(new Request("http://localhost/"));
    expect(html.status).toBe(200);
    expect(html.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const robots = await app.handle(new Request("http://localhost/robots.txt"));
    expect(robots.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  });

  test("guess chart zip accepts download_token and sets the confirmation cookie", async () => {
    const { app, db } = await withApp();
    const invalid = await app.handle(new Request("http://localhost/api/v1/guess-game/charts/download.zip?ids=1&download_token=short"));
    expect(invalid.status).toBe(422);
    const register = await app.handle(
      new Request("http://localhost/api/v1/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_code: "zip-user", qq_id: "10008", password: "secret1", identity: "participant" }),
      }),
    );
    const cookie = register.headers.get("set-cookie") ?? "";
    const created = await app.handle(
      new Request("http://localhost/api/v1/song-pool/me", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ song_name: "Zip Song", artist: "Artist", song_type: "A" }),
      }),
    );
    const song = (await created.json()) as { id: number };
    db.query("UPDATE event_settings SET phase_mode = 'manual', manual_phase = 'submission_1'").run();
    const JSZip = (await import("jszip")).default;
    const archive = new JSZip();
    archive.file("nested/maidata.txt", "&title=Zip\n&artist=Artist\n&lv_4=13\n&inote_4=(120){1},\n");
    archive.file("nested/bg.png", Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
    archive.file("nested/track.mp3", Buffer.concat([Buffer.from("FFFB9064", "hex"), Buffer.alloc(413), Buffer.from("FFFB9064", "hex"), Buffer.alloc(413)]));
    const form = new FormData();
    form.append("song_id", String(song.id));
    form.append("track", "normal");
    form.append("file", new File([Buffer.from(await archive.generateAsync({ type: "uint8array" }))], "chart.zip", { type: "application/zip" }));
    expect((await app.handle(new Request("http://localhost/api/v1/submissions", { method: "POST", headers: { cookie }, body: form }))).status).toBe(200);
    db.query("UPDATE event_settings SET phase_mode = 'manual', manual_phase = 'guess'").run();
    const chart = db.query("SELECT id FROM guess_charts ORDER BY id DESC LIMIT 1").get() as { id: number };
    const token = "a".repeat(32);
    const zip = await app.handle(new Request(`http://localhost/api/v1/guess-game/charts/download.zip?ids=${chart.id}&download_token=${token}`));
    expect(zip.status).toBe(200);
    const confirmation = zip.headers.get("set-cookie") ?? "";
    expect(confirmation).toContain(`zppz_download_${token}=1`);
    expect(confirmation.toLowerCase()).toContain("max-age=300");
    expect(confirmation.toLowerCase()).toContain("path=/");
  });

  test("archive chart listing filters by submitter_user_id", async () => {
    const { app, db } = await withApp();
    const now = "2026-01-02 03:04:05.930445";
    db.query("INSERT INTO events (name, slug, is_current, created_at, updated_at) VALUES ('old', 'old-event', 0, ?, ?)").run(now, now);
    const event = db.query("SELECT id FROM events WHERE slug = 'old-event'").get() as { id: number };
    db.query(
      "INSERT INTO users (user_code, qq_id, password_hash, identity, display_name, is_active, created_at, updated_at) VALUES ('alice', '1', 'x', 'participant', 'Alice', 1, ?, ?)",
    ).run(now, now);
    const user = db.query("SELECT id FROM users WHERE user_code = 'alice'").get() as { id: number };
    db.query(
      `INSERT INTO submissions (
        event_id, user_id, source_song_id, source_kind, track, file_name, storage_path, public_package_status,
        public_package_message, file_size, review_status, review_note, created_at, updated_at
      ) VALUES (?, ?, NULL, 'self', 'exhibition', 'chart.zip', 'charts/a.zip', 'ready', '', 1, 'approved', '', ?, ?)`,
    ).run(event.id, user.id, now, now);
    const submission = db.query("SELECT id FROM submissions WHERE file_name = 'chart.zip'").get() as { id: number };
    db.query(
      `INSERT INTO guess_charts (
        event_id, title, author, designer, level, lane, guess_group_key, source_submission_type, source_submission_id,
        source_level_slot, cover_path, storage_path, is_self_selected, plays, created_at, updated_at
      ) VALUES (?, 'Song', 'Artist', 'Designer', '13', 'master', 'song', 'exhibition', ?, '1', '', 'charts/a.zip', 0, 0, ?, ?)`,
    ).run(event.id, submission.id, now, now);

    const listed = await app.handle(new Request("http://localhost/api/v1/guess-archive/charts"));
    expect(listed.status).toBe(200);
    const rows = (await listed.json()) as Array<{ submitter_user_id: number | null; created_at: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.submitter_user_id).toBe(user.id);
    expect(rows[0]?.created_at).toBe("2026-01-02T03:04:05.930445");

    const filtered = await app.handle(new Request(`http://localhost/api/v1/guess-archive/charts?submitter_user_id=${user.id}`));
    expect(((await filtered.json()) as unknown[]).length).toBe(1);
    const missed = await app.handle(new Request("http://localhost/api/v1/guess-archive/charts?submitter_user_id=999999"));
    expect(((await missed.json()) as unknown[]).length).toBe(0);
  });
});
