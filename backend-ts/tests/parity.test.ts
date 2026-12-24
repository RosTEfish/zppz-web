import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import JSZip from "jszip";
import { resetSettingsCache } from "../src/core/config.ts";
import { closeDb, openDatabase, setDb } from "../src/db/client.ts";
import { prepareDatabase } from "../src/db/prepare.ts";
import { createApp } from "../src/http/app.ts";
import { resetLoginAttempts } from "../src/modules/auth/rateLimit.ts";
import { buildZip } from "../src/modules/storage/downloads.ts";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { jsonDecodeOffset } from "../src/http/jsonOffset.ts";
import { verifyPassword } from "../src/core/password.ts";
import { materializePublicationEvents } from "../src/modules/webhooks/service.ts";
import { getSettings } from "../src/core/config.ts";

async function withApp() {
  const dir = mkdtempSync(join(tmpdir(), "zppz-parity-"));
  process.env.DATA_DIR = dir;
  process.env.DATABASE_URL = `sqlite:///${join(dir, "app.db")}`;
  process.env.ADMIN_SEED_PASSWORD = "change-me-please";
  process.env.ADMIN_SEED_CODE = "admin";
  process.env.SECRET_KEY = "test-secret-key-value";
  process.env.WEBHOOK_SIGNING_MASTER_KEY = "test-webhook-signing-key";
  resetSettingsCache();
  resetLoginAttempts();
  const db = openDatabase(join(dir, "app.db"));
  setDb(db);
  await prepareDatabase(db);
  return { app: createApp({ skipSchemaCheck: true }), db, dir };
}

async function login(app: ReturnType<typeof createApp>, userCode: string, password: string) {
  const response = await app.handle(
    new Request("http://localhost/api/v1/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ user_code: userCode, password }),
    }),
  );
  expect(response.status).toBe(200);
  return response.headers.get("set-cookie") ?? "";
}

async function setPhase(db: ReturnType<typeof openDatabase>, phase: string) {
  db.query("UPDATE event_settings SET phase_mode = 'manual', manual_phase = ?").run(phase);
}

function pngCover(): Buffer {
  return Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
}

async function archiveBytes(title: string): Promise<Buffer> {
  const zip = new JSZip();
  zip.file("nested/maidata.txt", `&title=${title}\n&artist=Artist\n&lv_4=13\n&inote_4=(120){1},\n`);
  zip.file("nested/bg.png", pngCover());
  zip.file("nested/track.mp3", Buffer.concat([Buffer.from("FFFB9064", "hex"), Buffer.alloc(413), Buffer.from("FFFB9064", "hex"), Buffer.alloc(413)]));
  return Buffer.from(await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" }));
}

afterEach(() => {
  closeDb();
  resetSettingsCache();
});

describe("python parity contracts", () => {
  test("unknown /api path matches the Python process", async () => {
    const { app } = await withApp();
    const response = await app.handle(new Request("http://localhost/api/v1/does-not-exist"));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(await response.json()).toEqual({ detail: "Not found" });
  });

  test("JSON API responses use the Python Content-Type", async () => {
    const { app } = await withApp();
    const health = await app.handle(new Request("http://localhost/health"));
    expect(health.status).toBe(200);
    expect(health.headers.get("content-type")).toBe("application/json");
    const current = await app.handle(new Request("http://localhost/api/v1/events/current"));
    expect(current.status).toBe(200);
    expect(current.headers.get("content-type")).toBe("application/json");
    const invalid = await app.handle(
      new Request("http://localhost/api/v1/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{",
      }),
    );
    expect(invalid.status).toBe(422);
    expect(invalid.headers.get("content-type")).toBe("application/json");
    const cookie = await login(app, "admin", "change-me-please");
    const pagination = await app.handle(new Request("http://localhost/api/v1/admin/submissions?limit=0", { headers: { cookie } }));
    expect(pagination.status).toBe(422);
    expect(pagination.headers.get("content-type")).toBe("application/json");
    const gzip = await app.handle(new Request("http://localhost/api/v1/bootstrap", { headers: { "accept-encoding": "gzip" } }));
    expect(gzip.status).toBe(200);
    expect(gzip.headers.get("content-encoding")).toBe("gzip");
    expect(gzip.headers.get("content-type")).toBe("application/json");
    const js = await app.handle(new Request("http://localhost/assets/AdminBanlist-BT97BsK9.js"));
    expect(js.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
  });

  test("invalid JSON loc includes the decode offset", async () => {
    const { app } = await withApp();
    const response = await app.handle(
      new Request("http://localhost/api/v1/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{",
      }),
    );
    expect(response.status).toBe(422);
    const payload = (await response.json()) as { detail: Array<{ loc: unknown[]; type: string }> };
    expect(payload.detail[0]?.type).toBe("json_invalid");
    expect(payload.detail[0]?.loc).toEqual(["body", 1]);
    expect(payload.detail[0]).toMatchObject({ ctx: { error: "Expecting property name enclosed in double quotes" } });
    expect(jsonDecodeOffset("{")).toBe(1);
    expect(jsonDecodeOffset('{"user_code":')).toBe(13);
    expect(jsonDecodeOffset("tru")).toBe(0);
  });

  test("admin submission pagination rejects out-of-range limit and offset", async () => {
    const { app } = await withApp();
    const cookie = await login(app, "admin", "change-me-please");
    const low = await app.handle(new Request("http://localhost/api/v1/admin/submissions?limit=0", { headers: { cookie } }));
    expect(low.status).toBe(422);
    expect(await low.json()).toEqual({
      detail: [
        {
          type: "greater_than_equal",
          loc: ["query", "limit"],
          msg: "Input should be greater than or equal to 1",
          input: "0",
          ctx: { ge: 1 },
        },
      ],
    });
    const high = await app.handle(new Request("http://localhost/api/v1/admin/submissions?limit=101", { headers: { cookie } }));
    expect(high.status).toBe(422);
    expect(((await high.json()) as { detail: Array<{ type: string; msg: string }> }).detail[0]).toMatchObject({
      type: "less_than_equal",
      msg: "Input should be less than or equal to 100",
    });
    const offset = await app.handle(new Request("http://localhost/api/v1/admin/submissions?offset=-1", { headers: { cookie } }));
    expect(offset.status).toBe(422);
    expect(((await offset.json()) as { detail: Array<{ type: string }> }).detail[0]?.type).toBe("greater_than_equal");
  });

  test("session cookie keeps Python attributes and Bearer still works", async () => {
    const { app } = await withApp();
    const loginResponse = await app.handle(
      new Request("http://localhost/api/v1/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_code: "admin", password: "change-me-please" }),
      }),
    );
    const cookie = loginResponse.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("zppz_session=");
    expect(cookie).toContain("HttpOnly");
    expect(cookie.toLowerCase()).toContain("samesite=lax");
    expect(cookie).toContain("Path=/");
    expect(cookie).toMatch(/Max-Age=\d+/);
    const token = cookie.split(";")[0]?.split("=").slice(1).join("=") ?? "";
    const me = await app.handle(new Request("http://localhost/api/v1/auth/me", { headers: { authorization: `Bearer ${token}` } }));
    expect(me.status).toBe(200);
    const logout = await app.handle(new Request("http://localhost/api/v1/auth/logout", { method: "POST", headers: { cookie } }));
    const cleared = logout.headers.get("set-cookie") ?? "";
    expect(cleared).toContain("Max-Age=0");
    expect(cleared).toContain("HttpOnly");
  });

  test("admin roles follow SQLAlchemy relationship order", async () => {
    const { app, db } = await withApp();
    const cookie = await login(app, "admin", "change-me-please");
    const me = await app.handle(new Request("http://localhost/api/v1/auth/me", { headers: { cookie } }));
    const payload = (await me.json()) as { user: { roles: string[] } };
    const ordered = db
      .query(
        "SELECT roles.name FROM roles JOIN user_roles ON user_roles.role_id = roles.id WHERE user_roles.user_id = (SELECT id FROM users WHERE user_code = 'admin') ORDER BY roles.id",
      )
      .all() as Array<{ name: string }>;
    expect(payload.user.roles).toEqual(ordered.map((row) => row.name));
  });

  test("song-pool CSV import accepts quoted commas and export matches Python writer", async () => {
    const { app, db } = await withApp();
    const register = await app.handle(
      new Request("http://localhost/api/v1/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_code: "csv-player", qq_id: "10002", password: "secret1", identity: "participant" }),
      }),
    );
    const playerCookie = register.headers.get("set-cookie") ?? "";
    const created = await app.handle(
      new Request("http://localhost/api/v1/song-pool/me", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: playerCookie },
        body: JSON.stringify({ song_name: "Before", artist: "Old", song_type: "A", remark: "" }),
      }),
    );
    expect(created.status).toBe(200);
    const song = (await created.json()) as { id: number };
    expect((db.query("SELECT COUNT(*) AS n FROM domain_events").get() as { n: number }).n).toBe(0);
    const adminCookie = await login(app, "admin", "change-me-please");
    const exported = await app.handle(new Request("http://localhost/api/v1/admin/song-pool/export.csv", { headers: { cookie: adminCookie } }));
    expect(exported.status).toBe(200);
    const exportedBytes = Buffer.from(await exported.arrayBuffer());
    expect(exportedBytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(true);
    const exportedText = exportedBytes.subarray(3).toString("utf8");
    expect(exportedText).toContain('"分类(A=Pop+术力口,B=通常意义音游核,C=小众宝藏乐曲)"');
    expect(exportedText.endsWith("\r\n")).toBe(true);
    expect(exportedText.includes("\n") && !exportedText.replaceAll("\r\n", "").includes("\n")).toBe(true);

    const csv = `曲目ID,曲名,曲师,备注,分类\n${song.id},"After, Name","Artist ""Q""","line\nbreak",C\n`;
    const form = new FormData();
    form.append("file", new File([csv], "songs.csv", { type: "text/csv" }));
    const imported = await app.handle(
      new Request("http://localhost/api/v1/admin/song-pool/import.csv", { method: "POST", headers: { cookie: adminCookie }, body: form }),
    );
    expect(imported.status).toBe(200);
    const row = db.query("SELECT song_name, artist, remark, song_type FROM songs WHERE id = ?").get(song.id) as {
      song_name: string;
      artist: string;
      remark: string;
      song_type: string;
    };
    expect(row).toEqual({ song_name: "After, Name", artist: 'Artist "Q"', remark: "line\nbreak", song_type: "C" });
    const pool = await app.handle(new Request("http://localhost/api/v1/song-pool/me", { headers: { cookie: playerCookie } }));
    expect(pool.status).toBe(200);
    expect(((await pool.json()) as Array<{ submitter?: { display_name: string }; submitted_by?: unknown }>)[0]?.submitter?.display_name).toBe("csv-player");

    const gbk = Buffer.from(`曲目ID,曲名,曲师,备注,分类\n${song.id},GBK名,GBK师,备注,B\n`, "binary");
    const gbkForm = new FormData();
    const encoded = Buffer.from(
      new TextEncoder().encode("placeholder"),
    );
    void encoded;
    const iconv = (text: string) => {
      const { spawnSync } = require("node:child_process") as typeof import("node:child_process");
      const result = spawnSync("python3", ["-c", "import sys; sys.stdout.buffer.write(sys.stdin.read().encode('gbk'))"], {
        input: text,
      });
      return Buffer.from(result.stdout);
    };
    void gbk;
    const gbkBody = iconv(`曲目ID,曲名,曲师,备注,分类\n${song.id},GBK名,GBK师,备注,B\n`);
    const gbkUpload = new FormData();
    gbkUpload.append("file", new File([gbkBody], "songs.csv", { type: "text/csv" }));
    const gbkImported = await app.handle(
      new Request("http://localhost/api/v1/admin/song-pool/import.csv", { method: "POST", headers: { cookie: adminCookie }, body: gbkUpload }),
    );
    expect(gbkImported.status).toBe(200);
    const gbkRow = db.query("SELECT song_name, artist, song_type FROM songs WHERE id = ?").get(song.id) as {
      song_name: string;
      artist: string;
      song_type: string;
    };
    expect(gbkRow).toEqual({ song_name: "GBK名", artist: "GBK师", song_type: "B" });
  });

  test("zip packaging stores media and deflates text while keeping member order", async () => {
    const zip = await buildZip([
      { name: "track.mp3", data: Buffer.from("audio-bytes"), stored: true },
      { name: "maidata.txt", data: Buffer.from("&title=demo\n"), stored: false },
      { name: "_下载报告.txt", data: Buffer.from("report"), stored: false },
    ]);
    const loaded = await JSZip.loadAsync(zip);
    expect(Object.keys(loaded.files)).toEqual(["track.mp3", "maidata.txt", "_下载报告.txt"]);
    expect(await loaded.file("track.mp3")!.async("string")).toBe("audio-bytes");
    expect(await loaded.file("maidata.txt")!.async("string")).toBe("&title=demo\n");
    const raw = zip.toString("binary");
    const localHeader = (name: string) => {
      const index = raw.indexOf(name);
      return zip.readUInt16LE(index - 30 + 8);
    };
    expect(localHeader("track.mp3")).toBe(0);
    expect(localHeader("maidata.txt")).toBe(8);
  });

  test("ordinary bcrypt hashes verify through the password helper", async () => {
    const hash2b = await Bun.password.hash("secret123", { algorithm: "bcrypt", cost: 4 });
    expect(await verifyPassword("secret123", hash2b)).toBe(true);
    const hash2a = `$2a$${hash2b.slice(4)}`;
    const hash2y = `$2y$${hash2b.slice(4)}`;
    expect(await verifyPassword("secret123", hash2a)).toBe(true);
    expect(await verifyPassword("secret123", hash2y)).toBe(true);
    expect(await verifyPassword("wrong", hash2b)).toBe(false);
  });

  test("deprecated multipart submission upload and replace stay available", async () => {
    const { app, db } = await withApp();
    const register = await app.handle(
      new Request("http://localhost/api/v1/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_code: "uploader", qq_id: "10003", password: "secret1", identity: "participant" }),
      }),
    );
    const cookie = register.headers.get("set-cookie") ?? "";
    const created = await app.handle(
      new Request("http://localhost/api/v1/song-pool/me", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ song_name: "Upload Song", artist: "Artist", song_type: "A" }),
      }),
    );
    expect(created.status).toBe(200);
    const song = (await created.json()) as { id: number };
    await setPhase(db, "submission_1");
    const form = new FormData();
    form.append("song_id", String(song.id));
    form.append("track", "normal");
    form.append("file", new File([await archiveBytes("first")], "chart.zip", { type: "application/zip" }));
    const uploaded = await app.handle(new Request("http://localhost/api/v1/submissions", { method: "POST", headers: { cookie }, body: form }));
    expect(uploaded.status).toBe(200);
    const submission = (await uploaded.json()) as { id: number; file_name: string; review_status: string };
    expect(submission.file_name).toBe("chart.zip");
    expect(submission.review_status).toBe("approved");
    expect((db.query("SELECT COUNT(*) AS n FROM submission_processing_jobs").get() as { n: number }).n).toBe(0);
    expect((db.query("SELECT payload_json FROM domain_events WHERE topic = 'guess.state' ORDER BY id DESC LIMIT 1").get() as { payload_json: string }).payload_json).toBe('{"sources":["GuessChart"]}');
    const downloaded = await app.handle(new Request(`http://localhost/api/v1/submissions/${submission.id}/download`, { headers: { cookie } }));
    expect(downloaded.status).toBe(200);
    const downloadedZip = await JSZip.loadAsync(Buffer.from(await downloaded.arrayBuffer()));
    expect(Object.keys(downloadedZip.files).filter((name) => !name.endsWith("/"))).toEqual(["nested/bg.png", "nested/maidata.txt", "nested/track.mp3"]);
    expect(Object.keys(downloadedZip.files).some((name) => name.endsWith("/"))).toBe(false);

    const replaceForm = new FormData();
    replaceForm.append("track", "normal");
    replaceForm.append("file", new File([await archiveBytes("second")], "chart-new.zip", { type: "application/zip" }));
    const replaced = await app.handle(
      new Request(`http://localhost/api/v1/submissions/${submission.id}/replace`, { method: "POST", headers: { cookie }, body: replaceForm }),
    );
    expect(replaced.status).toBe(200);
    expect(((await replaced.json()) as { file_name: string }).file_name).toBe("chart-new.zip");

    const adminCookie = await login(app, "admin", "change-me-please");
    const adminForm = new FormData();
    adminForm.append("file", new File([await archiveBytes("admin")], "admin.zip", { type: "application/zip" }));
    const adminReplaced = await app.handle(
      new Request(`http://localhost/api/v1/admin/submissions/${submission.id}/replace`, {
        method: "POST",
        headers: { cookie: adminCookie },
        body: adminForm,
      }),
    );
    expect(adminReplaced.status).toBe(200);
    expect(((await adminReplaced.json()) as { file_name: string }).file_name).toBe("admin.zip");
  });

  test("password change keeps the current session and revokes the others", async () => {
    const { app } = await withApp();
    const register = await app.handle(
      new Request("http://localhost/api/v1/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_code: "multi-session", qq_id: "10004", password: "secret123", identity: "participant" }),
      }),
    );
    const first = register.headers.get("set-cookie") ?? "";
    const secondLogin = await app.handle(
      new Request("http://localhost/api/v1/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_code: "multi-session", password: "secret123" }),
      }),
    );
    const second = secondLogin.headers.get("set-cookie") ?? "";
    const changed = await app.handle(
      new Request("http://localhost/api/v1/auth/change-password", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: first },
        body: JSON.stringify({ old_password: "secret123", new_password: "new-secret-456" }),
      }),
    );
    expect(changed.status).toBe(200);
    expect((await app.handle(new Request("http://localhost/api/v1/auth/me", { headers: { cookie: first } }))).status).toBe(200);
    expect((await app.handle(new Request("http://localhost/api/v1/auth/me", { headers: { cookie: second } }))).status).toBe(401);
  });

  test("song pool requires auth and repeated login failures are limited", async () => {
    const { app } = await withApp();
    expect((await app.handle(new Request("http://localhost/api/v1/song-pool/me"))).status).toBe(401);
    for (let index = 0; index < 8; index += 1) {
      const failed = await app.handle(
        new Request("http://localhost/api/v1/auth/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ user_code: "admin", password: "wrong-password" }),
        }),
      );
      expect(failed.status).toBe(401);
    }
    const blocked = await app.handle(
      new Request("http://localhost/api/v1/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_code: "admin", password: "change-me-please" }),
      }),
    );
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).toBeTruthy();
  });

  test("admin password reset revokes every session for that user", async () => {
    const { app, db } = await withApp();
    const register = await app.handle(
      new Request("http://localhost/api/v1/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_code: "reset-target", qq_id: "10005", password: "secret123", identity: "participant" }),
      }),
    );
    const cookie = register.headers.get("set-cookie") ?? "";
    const user = db.query("SELECT id FROM users WHERE user_code = 'reset-target'").get() as { id: number };
    const adminCookie = await login(app, "admin", "change-me-please");
    const reset = await app.handle(
      new Request("http://localhost/api/v1/admin/users/reset-password", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: adminCookie },
        body: JSON.stringify({ user_id: user.id, new_password: "reset-secret" }),
      }),
    );
    expect(reset.status).toBe(200);
    expect((await app.handle(new Request("http://localhost/api/v1/auth/me", { headers: { cookie } }))).status).toBe(401);
    const relogin = await app.handle(
      new Request("http://localhost/api/v1/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_code: "reset-target", password: "reset-secret" }),
      }),
    );
    expect(relogin.status).toBe(200);
  });

  test("webhook publication snapshots the first stored cover", async () => {
    const { db } = await withApp();
    const coverDir = `${getSettings().assetsDir}/guess-covers`;
    mkdirSync(coverDir, { recursive: true });
    writeFileSync(`${coverDir}/j-cover.png`, pngCover());
    const eventId = (db.query("SELECT id FROM events WHERE is_current = 1").get() as { id: number }).id;
    const now = "2026-01-02 03:04:05.000000";
    db.query(
      `INSERT INTO guess_charts (event_id, title, author, designer, level, lane, guess_group_key, source_submission_type, source_submission_id, source_level_slot, cover_path, storage_path, is_self_selected, plays, created_at, updated_at)
       VALUES (?, 'Webhook Song', 'Artist', 'Designer', '13', 'j', 'webhook||artist', 'j', 1, '4', '/api/v1/assets/guess-covers/j-cover.png', 'events/1/j.zip', 0, 0, ?, ?)`,
    ).run(eventId, now, now);
    expect(await materializePublicationEvents()).toBe(1);
    const asset = db.query("SELECT content_type, width, height FROM webhook_event_assets").get() as {
      content_type: string;
      width: number;
      height: number;
    } | null;
    expect(asset).toEqual({ content_type: "image/png", width: 1, height: 1 });
  });

  test("damaged mp3 uploads are rejected and valid CBR duration matches Python", async () => {
    const { app, db } = await withApp();
    const register = await app.handle(
      new Request("http://localhost/api/v1/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_code: "audio-user", qq_id: "10004", password: "secret1", identity: "participant" }),
      }),
    );
    const cookie = register.headers.get("set-cookie") ?? "";
    const created = await app.handle(
      new Request("http://localhost/api/v1/song-pool/me", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ song_name: "Audio Song", artist: "Artist", song_type: "A" }),
      }),
    );
    const song = (await created.json()) as { id: number };
    await setPhase(db, "submission_1");

    const damaged = new JSZip();
    damaged.file("nested/maidata.txt", "&title=Damaged\n&artist=Artist\n&lv_4=13\n&inote_4=(120){1},\n");
    damaged.file("nested/bg.png", pngCover());
    damaged.file("nested/track.mp3", Buffer.concat([Buffer.from("FFFB9064", "hex"), Buffer.alloc(413)]));
    const damagedForm = new FormData();
    damagedForm.append("song_id", String(song.id));
    damagedForm.append("track", "normal");
    damagedForm.append("file", new File([Buffer.from(await damaged.generateAsync({ type: "uint8array" }))], "damaged.zip", { type: "application/zip" }));
    const rejected = await app.handle(new Request("http://localhost/api/v1/submissions", { method: "POST", headers: { cookie }, body: damagedForm }));
    expect(rejected.status).toBe(422);
    expect(rejected.headers.get("content-type")).toBe("application/json");
    expect(await rejected.json()).toEqual({ detail: "track.mp3 音频损坏或无法解析" });

    const valid = new JSZip();
    valid.file("nested/maidata.txt", "&title=Valid\n&artist=Artist\n&lv_4=13\n&inote_4=(120){1},\n");
    valid.file("nested/bg.png", pngCover());
    valid.file("nested/track.mp3", readFileSync(join(import.meta.dir, "fixtures/valid-cbr.mp3")));
    const validForm = new FormData();
    validForm.append("song_id", String(song.id));
    validForm.append("track", "normal");
    validForm.append("file", new File([Buffer.from(await valid.generateAsync({ type: "uint8array" }))], "valid.zip", { type: "application/zip" }));
    const accepted = await app.handle(new Request("http://localhost/api/v1/submissions", { method: "POST", headers: { cookie }, body: validForm }));
    expect(accepted.status).toBe(200);
    const submission = (await accepted.json()) as { id: number; track_duration_seconds: number };
    expect(submission.track_duration_seconds).toBe(7.340408163265306);
    expect((db.query("SELECT track_duration_seconds FROM submissions WHERE id = ?").get(submission.id) as { track_duration_seconds: number }).track_duration_seconds).toBe(7.340408163265306);
  });
});
