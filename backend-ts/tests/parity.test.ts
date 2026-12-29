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
import { mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { jsonDecodeOffset } from "../src/http/jsonOffset.ts";
import { verifyPassword } from "../src/core/password.ts";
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

function cookieParts(header: string): { name: string; value: string; attrs: string } {
  const [pair = "", ...rest] = header.split(";");
  const eq = pair.indexOf("=");
  const rawValue = eq >= 0 ? pair.slice(eq + 1).trim() : "";
  return {
    name: eq >= 0 ? pair.slice(0, eq).trim() : pair.trim(),
    value: rawValue.replace(/^"(.*)"$/, "$1"),
    attrs: rest.join(";").toLowerCase(),
  };
}

function starletteEtag(path: string): string {
  const result = Bun.spawnSync([
    "python3",
    "-c",
    "import hashlib, os, sys\nst = os.stat(sys.argv[1])\nprint('\"' + hashlib.md5((str(st.st_mtime) + '-' + str(st.st_size)).encode(), usedforsecurity=False).hexdigest() + '\"')",
    path,
  ]);
  expect(result.exitCode).toBe(0);
  return result.stdout.toString().trim();
}

function setMtimeNs(path: string, mtimeNs: bigint): void {
  const result = Bun.spawnSync(["python3", "-c", "import os, sys\nns = int(sys.argv[2])\nos.utime(sys.argv[1], ns=(ns, ns))", path, mtimeNs.toString()]);
  expect(result.exitCode).toBe(0);
}

function pngCover(): Buffer {
  return Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
}

function zipMembers(bytes: Buffer): Array<{ name: string; externalAttr: number; flag: number; extraLen: number }> {
  const members: Array<{ name: string; externalAttr: number; flag: number; extraLen: number }> = [];
  let eocd = -1;
  for (let offset = bytes.length - 22; offset >= 0; offset -= 1) {
    if (bytes.readUInt32LE(offset) === 0x06054b50) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) return members;
  const count = bytes.readUInt16LE(eocd + 10);
  let offset = bytes.readUInt32LE(eocd + 16);
  for (let index = 0; index < count && offset + 46 <= bytes.length; index += 1) {
    if (bytes.readUInt32LE(offset) !== 0x02014b50) break;
    const nameLen = bytes.readUInt16LE(offset + 28);
    const extraLen = bytes.readUInt16LE(offset + 30);
    const commentLen = bytes.readUInt16LE(offset + 32);
    members.push({
      name: bytes.subarray(offset + 46, offset + 46 + nameLen).toString("utf8"),
      externalAttr: bytes.readUInt32LE(offset + 38),
      flag: bytes.readUInt16LE(offset + 8),
      extraLen,
    });
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return members;
}

function localZipHeader(bytes: Buffer): { flag: number; extraLen: number; extra: Buffer } {
  const nameLen = bytes.readUInt16LE(26);
  const extraLen = bytes.readUInt16LE(28);
  return {
    flag: bytes.readUInt16LE(6),
    extraLen,
    extra: bytes.subarray(30 + nameLen, 30 + nameLen + extraLen),
  };
}

async function uploadChart(app: ReturnType<typeof createApp>, db: ReturnType<typeof openDatabase>, cookie: string, title: string, fileName = "chart.zip") {
  const created = await app.handle(
    new Request("http://localhost/api/v1/song-pool/me", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ song_name: `${title} Song`, artist: "Artist", song_type: "A" }),
    }),
  );
  expect(created.status).toBe(200);
  const song = (await created.json()) as { id: number };
  await setPhase(db, "submission_1");
  const form = new FormData();
  form.append("song_id", String(song.id));
  form.append("track", "normal");
  form.append("file", new File([await archiveBytes(title)], fileName, { type: "application/zip" }));
  const uploaded = await app.handle(new Request("http://localhost/api/v1/submissions", { method: "POST", headers: { cookie }, body: form }));
  expect(uploaded.status).toBe(200);
  return (await uploaded.json()) as { id: number };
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
  delete process.env.PREVIEW_ENABLED;
  delete process.env.PREVIEW_PLAYER_URL;
  delete process.env.PREVIEW_PLAYER_ORIGIN;
  delete process.env.PREVIEW_RENDERER_URL;
  delete process.env.SECURE_COOKIES;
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

  test("session cookie keeps functional attributes and Bearer still works", async () => {
    const { app } = await withApp();
    const loginResponse = await app.handle(
      new Request("http://localhost/api/v1/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_code: "admin", password: "change-me-please" }),
      }),
    );
    const cookie = loginResponse.headers.get("set-cookie") ?? "";
    const loginCookie = cookieParts(cookie);
    expect(loginCookie.name).toBe("zppz_session");
    expect(loginCookie.value.length).toBeGreaterThan(0);
    expect(loginCookie.attrs).toContain("httponly");
    expect(loginCookie.attrs).toContain("samesite=lax");
    expect(loginCookie.attrs).toContain("path=/");
    expect(loginCookie.attrs).toMatch(/max-age=\d+/);
    expect(loginCookie.attrs).not.toContain("secure");
    const me = await app.handle(new Request("http://localhost/api/v1/auth/me", { headers: { authorization: `Bearer ${loginCookie.value}` } }));
    expect(me.status).toBe(200);
    const logout = await app.handle(new Request("http://localhost/api/v1/auth/logout", { method: "POST", headers: { cookie } }));
    const cleared = cookieParts(logout.headers.get("set-cookie") ?? "");
    expect(cleared.name).toBe("zppz_session");
    expect(cleared.attrs).toContain("max-age=0");
    expect(cleared.attrs).toContain("httponly");
    expect(cleared.attrs).toContain("path=/");
    expect((await app.handle(new Request("http://localhost/api/v1/auth/me", { headers: { cookie } }))).status).toBe(401);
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
    expect(downloaded.headers.get("content-disposition")).toBe('attachment; filename="chart.zip"');
    const downloadedBytes = Buffer.from(await downloaded.arrayBuffer());
    const downloadedZip = await JSZip.loadAsync(downloadedBytes);
    expect(Object.keys(downloadedZip.files).filter((name) => !name.endsWith("/"))).toEqual(["nested/bg.png", "nested/maidata.txt", "nested/track.mp3"]);
    expect(Object.keys(downloadedZip.files).some((name) => name.endsWith("/"))).toBe(false);
    const zipMethod = (name: string) => {
      const raw = downloadedBytes.toString("binary");
      const index = raw.indexOf(name);
      return downloadedBytes.readUInt16LE(index - 30 + 8);
    };
    expect(zipMethod("nested/maidata.txt")).toBe(8);
    expect(zipMethod("nested/track.mp3")).toBe(0);
    expect(zipMethod("nested/bg.png")).toBe(0);
    const local = new Date();
    const localHeader = downloadedBytes.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    const dosTime = downloadedBytes.readUInt16LE(localHeader + 10);
    const dosDate = downloadedBytes.readUInt16LE(localHeader + 12);
    expect((dosDate >> 9) + 1980).toBe(local.getFullYear());
    expect((dosDate >> 5) & 0x0f).toBe(local.getMonth() + 1);
    expect(dosDate & 0x1f).toBe(local.getDate());
    expect(dosTime >> 11).toBe(local.getHours());
    expect((dosTime >> 5) & 0x3f).toBe(local.getMinutes());
    const central = downloadedBytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    expect(downloadedBytes.readUInt32LE(central + 38)).toBe(0x81a40000);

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

  test("preview manifest matches Python renderer, version, expiry, and disabled failure", async () => {
    const { app, db } = await withApp();
    process.env.PREVIEW_ENABLED = "false";
    resetSettingsCache();
    const register = await app.handle(
      new Request("http://localhost/api/v1/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_code: "preview-user", qq_id: "10005", password: "secret1", identity: "participant" }),
      }),
    );
    const cookie = register.headers.get("set-cookie") ?? "";
    const created = await app.handle(
      new Request("http://localhost/api/v1/song-pool/me", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ song_name: "Preview Song", artist: "Artist", song_type: "A" }),
      }),
    );
    const song = (await created.json()) as { id: number };
    const enabledSongResponse = await app.handle(
      new Request("http://localhost/api/v1/song-pool/me", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ song_name: "Preview Ready Song", artist: "Artist", song_type: "A" }),
      }),
    );
    expect(enabledSongResponse.status).toBe(200);
    const enabledSong = (await enabledSongResponse.json()) as { id: number };
    await setPhase(db, "submission_1");
    const form = new FormData();
    form.append("song_id", String(song.id));
    form.append("track", "normal");
    form.append("file", new File([await archiveBytes("preview")], "chart.zip", { type: "application/zip" }));
    const uploaded = await app.handle(new Request("http://localhost/api/v1/submissions", { method: "POST", headers: { cookie }, body: form }));
    expect(uploaded.status).toBe(200);
    const submission = (await uploaded.json()) as { id: number };

    process.env.PREVIEW_ENABLED = "false";
    resetSettingsCache();
    const disabled = await app.handle(new Request(`http://localhost/api/v1/submissions/${submission.id}/preview-manifest`, { headers: { cookie } }));
    expect(disabled.status).toBe(200);
    expect(await disabled.json()).toMatchObject({
      status: "processing",
      message: "预览素材准备中",
      assets: null,
    });
    let failed: { status: string; message: string; assets: unknown } | null = null;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await Bun.sleep(100);
      const polled = await app.handle(new Request(`http://localhost/api/v1/submissions/${submission.id}/preview-manifest`, { headers: { cookie } }));
      const payload = (await polled.json()) as { status: string; message: string; assets: unknown };
      if (payload.status !== "processing") {
        failed = payload;
        break;
      }
    }
    expect(failed).toMatchObject({
      status: "failed",
      message: "预览素材生成失败，请重新生成",
      assets: null,
    });
    expect((db.query("SELECT error_code FROM preview_bundles WHERE source_type = 'submission' AND source_id = ?").get(submission.id) as { error_code: string }).error_code).toBe(
      "preview_build_failed",
    );

    const enabledForm = new FormData();
    enabledForm.append("song_id", String(enabledSong.id));
    enabledForm.append("track", "normal");
    enabledForm.append("file", new File([await archiveBytes("preview-ready")], "chart.zip", { type: "application/zip" }));
    process.env.PREVIEW_ENABLED = "true";
    process.env.PREVIEW_PLAYER_URL = "https://preview.example/sdk/index.mjs";
    process.env.PREVIEW_PLAYER_ORIGIN = "https://preview.example";
    process.env.PREVIEW_RENDERER_URL = "";
    resetSettingsCache();
    const enabledUpload = await app.handle(new Request("http://localhost/api/v1/submissions", { method: "POST", headers: { cookie }, body: enabledForm }));
    expect(enabledUpload.status).toBe(200);
    const enabledSubmission = (await enabledUpload.json()) as { id: number };
    const enabledPath = (db.query("SELECT storage_path FROM submissions WHERE id = ?").get(enabledSubmission.id) as { storage_path: string }).storage_path;
    const manifestResponse = await app.handle(new Request(`http://localhost/api/v1/submissions/${enabledSubmission.id}/preview-manifest`, { headers: { cookie } }));
    expect(manifestResponse.status).toBe(200);
    const manifest = (await manifestResponse.json()) as {
      status: string;
      renderer_url: string;
      player_url: string;
      source_version: string;
      expires_at: string;
      assets: { maidata_url: string };
    };
    expect(manifest.status).toBe("ready");
    expect(manifest.player_url).toBe("https://preview.example/sdk/index.mjs");
    expect(manifest.renderer_url).toBe("https://preview.example/renderer/index.html");
    const { createHash } = await import("node:crypto");
    expect(manifest.source_version).toBe(createHash("sha256").update(enabledPath).digest("hex").slice(0, 16));
    expect(manifest.expires_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}$/);
    const asset = await app.handle(new Request(manifest.assets.maidata_url));
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(asset.headers.get("accept-ranges")).toBe("bytes");
    expect(asset.headers.get("last-modified")).toMatch(/GMT$/);
    expect(asset.headers.get("etag")).toMatch(/^"[0-9a-f]{32}"$/);
    const ranged = await app.handle(new Request(manifest.assets.maidata_url, { headers: { range: "bytes=0-3" } }));
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get("content-range")).toMatch(/^bytes 0-3\//);
    expect((await ranged.arrayBuffer()).byteLength).toBe(4);
  });

  test("guess and archive chart downloads match Python packages and metadata", async () => {
    const { app, db } = await withApp();
    const register = await app.handle(
      new Request("http://localhost/api/v1/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_code: "download-user", qq_id: "10006", password: "secret1", identity: "participant" }),
      }),
    );
    const cookie = register.headers.get("set-cookie") ?? "";
    const submission = await uploadChart(app, db, cookie, "Valid");
    await setPhase(db, "guess");
    const chart = db.query("SELECT id, title, level, is_self_selected FROM guess_charts WHERE source_submission_id = ?").get(submission.id) as {
      id: number;
      title: string;
      level: string;
      is_self_selected: number;
    };
    expect(chart.title).toBe("Valid");
    expect(chart.level).toBe("13");
    expect(chart.is_self_selected).toBe(1);

    const guessName = "Valid_13_自选_chart-package.zip";
    const guessDownload = await app.handle(new Request(`http://localhost/api/v1/guess-game/charts/${chart.id}/download`));
    expect(guessDownload.status).toBe(200);
    expect(guessDownload.headers.get("content-disposition")).toBe(`attachment; filename*=utf-8''Valid_13_%E8%87%AA%E9%80%89_chart-package.zip`);
    const guessBytes = Buffer.from(await guessDownload.arrayBuffer());
    const guessZip = await JSZip.loadAsync(guessBytes);
    expect(Object.keys(guessZip.files).sort()).toEqual(["bg.png", "maidata.txt", "track.mp3"]);
    expect(zipMembers(guessBytes).find((member) => member.name === "maidata.txt")?.externalAttr).toBe(25165824);
    expect(guessDownload.headers.get("accept-ranges")).toBe("bytes");
    expect(guessDownload.headers.get("etag")).toMatch(/^"[0-9a-f]{32}"$/);

    const guessMeta = await app.handle(new Request(`http://localhost/api/v1/guess-game/charts/${chart.id}/download-metadata`));
    expect(await guessMeta.json()).toEqual({
      download_url: `/api/v1/guess-game/charts/${chart.id}/download`,
      file_name: guessName,
      file_size: guessBytes.length,
      files: [],
    });

    const guessBatch = await app.handle(new Request(`http://localhost/api/v1/guess-game/charts/download.zip?ids=${chart.id}`));
    expect(guessBatch.status).toBe(200);
    const guessBatchZip = await JSZip.loadAsync(Buffer.from(await guessBatch.arrayBuffer()));
    const guessInnerName = `${chart.id}_Valid_13_自选_chart-package.zip`;
    expect(Object.keys(guessBatchZip.files)).toContain(guessInnerName);
    const guessInner = Buffer.from(await guessBatchZip.file(guessInnerName)!.async("uint8array"));
    expect(zipMembers(guessInner).find((member) => member.name === "maidata.txt")?.externalAttr).toBe(25165824);

    db.query("UPDATE events SET is_current = 0 WHERE is_current = 1").run();
    const now = "2026-01-02 03:04:05.000000";
    db.query("INSERT INTO events (name, slug, is_current, created_at, updated_at) VALUES ('Next', 'zppz-next', 1, ?, ?)").run(now, now);

    const archiveName = "Valid_13_自选_chart.zip";
    const archiveDownload = await app.handle(new Request(`http://localhost/api/v1/guess-archive/charts/${chart.id}/download`));
    expect(archiveDownload.status).toBe(200);
    expect(archiveDownload.headers.get("content-disposition")).toBe(`attachment; filename*=utf-8''Valid_13_%E8%87%AA%E9%80%89_chart.zip`);
    const archiveBytes = Buffer.from(await archiveDownload.arrayBuffer());
    const archiveZip = await JSZip.loadAsync(archiveBytes);
    expect(Object.keys(archiveZip.files).sort()).toEqual(["nested/bg.png", "nested/maidata.txt", "nested/track.mp3"]);

    const archiveMeta = await app.handle(new Request(`http://localhost/api/v1/guess-archive/charts/${chart.id}/download-metadata`));
    expect(await archiveMeta.json()).toEqual({
      download_url: `/api/v1/guess-archive/charts/${chart.id}/download`,
      file_name: archiveName,
      file_size: archiveBytes.length,
      files: [],
    });

    const archiveBatch = await app.handle(new Request(`http://localhost/api/v1/guess-archive/charts/download.zip?ids=${chart.id}`));
    expect(archiveBatch.status).toBe(200);
    const archiveBatchZip = await JSZip.loadAsync(Buffer.from(await archiveBatch.arrayBuffer()));
    const archiveInnerName = `${chart.id}_Valid_13_自选_chart.zip`;
    expect(Object.keys(archiveBatchZip.files)).toContain(archiveInnerName);
    const archiveInner = await JSZip.loadAsync(Buffer.from(await archiveBatchZip.file(archiveInnerName)!.async("uint8array")));
    expect(Object.keys(archiveInner.files).sort()).toEqual(["nested/bg.png", "nested/maidata.txt", "nested/track.mp3"]);
  });

  test("CORS and OPTIONS match Starlette CORSMiddleware", async () => {
    const { app } = await withApp();
    const allowed = "http://localhost:3000";
    const simple = await app.handle(new Request("http://localhost/health", { headers: { origin: allowed } }));
    expect(simple.status).toBe(200);
    expect(simple.headers.get("access-control-allow-origin")).toBe(allowed);
    expect(simple.headers.get("access-control-allow-credentials")).toBe("true");
    expect(simple.headers.get("access-control-allow-methods")).toBeNull();
    expect(simple.headers.get("access-control-allow-headers")).toBeNull();
    expect(simple.headers.get("vary")).toBe("Origin");
    expect(simple.headers.get("content-type")).toBe("application/json");

    const noOrigin = await app.handle(new Request("http://localhost/health"));
    expect(noOrigin.headers.get("vary")).toBe("Origin");
    expect(noOrigin.headers.get("content-type")).toBe("application/json");

    const preflight = await app.handle(
      new Request("http://localhost/health", {
        method: "OPTIONS",
        headers: { origin: allowed, "access-control-request-method": "GET" },
      }),
    );
    expect(preflight.status).toBe(200);
    expect(preflight.headers.get("access-control-allow-methods")).toBe("DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT, QUERY");
    expect(preflight.headers.get("access-control-max-age")).toBe("600");
    expect(preflight.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(preflight.headers.get("vary")).toBe("Origin, Access-Control-Request-Method, Access-Control-Request-Headers, Access-Control-Request-Private-Network");
    expect(await preflight.text()).toBe("OK");

    const denied = await app.handle(
      new Request("http://localhost/health", {
        method: "OPTIONS",
        headers: { origin: "http://evil.example", "access-control-request-method": "GET" },
      }),
    );
    expect(denied.status).toBe(400);
    expect(denied.headers.get("vary")).toBe("Origin, Access-Control-Request-Method, Access-Control-Request-Headers, Access-Control-Request-Private-Network");
    expect(await denied.text()).toBe("Disallowed CORS origin");

    const options = await app.handle(new Request("http://localhost/health", { method: "OPTIONS" }));
    expect(options.status).toBe(405);
    expect(options.headers.get("allow")).toBe("GET");
    expect(options.headers.get("content-type")).toBe("application/json");
    expect(await options.json()).toEqual({ detail: "Method Not Allowed" });

    const optionsWithOrigin = await app.handle(new Request("http://localhost/health", { method: "OPTIONS", headers: { origin: allowed } }));
    expect(optionsWithOrigin.status).toBe(405);
    expect(optionsWithOrigin.headers.get("allow")).toBe("GET");
    expect(optionsWithOrigin.headers.get("access-control-allow-origin")).toBe(allowed);
    expect(optionsWithOrigin.headers.get("access-control-allow-credentials")).toBe("true");

    const loginOptions = await app.handle(new Request("http://localhost/api/v1/auth/login", { method: "OPTIONS" }));
    expect(loginOptions.status).toBe(405);
    expect(loginOptions.headers.get("allow")).toBe("POST");

    const deniedSimple = await app.handle(new Request("http://localhost/health", { headers: { origin: "http://evil.example" } }));
    expect(deniedSimple.status).toBe(200);
    expect(deniedSimple.headers.get("access-control-allow-origin")).toBeNull();
    expect(deniedSimple.headers.get("access-control-allow-credentials")).toBe("true");
    expect(deniedSimple.headers.get("vary")).toBe("Origin");

    const deniedMethod = await app.handle(
      new Request("http://localhost/health", {
        method: "OPTIONS",
        headers: { origin: allowed, "access-control-request-method": "TRACE" },
      }),
    );
    expect(deniedMethod.status).toBe(400);
    expect(await deniedMethod.text()).toBe("Disallowed CORS method");
    expect(deniedMethod.headers.get("access-control-allow-origin")).toBe(allowed);
    expect(deniedMethod.headers.get("access-control-allow-credentials")).toBe("true");
    expect(deniedMethod.headers.get("vary")).toBe("Origin, Access-Control-Request-Method, Access-Control-Request-Headers, Access-Control-Request-Private-Network");
  });

  test("submission file downloads include Starlette validators", async () => {
    const { app, db } = await withApp();
    const register = await app.handle(
      new Request("http://localhost/api/v1/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_code: "file-user", qq_id: "10007", password: "secret1", identity: "participant" }),
      }),
    );
    const cookie = register.headers.get("set-cookie") ?? "";
    const submission = await uploadChart(app, db, cookie, "FileHeaders");
    const download = await app.handle(new Request(`http://localhost/api/v1/submissions/${submission.id}/download`, { headers: { cookie } }));
    expect(download.status).toBe(200);
    expect(download.headers.get("content-disposition")).toBe('attachment; filename="chart.zip"');
    expect(download.headers.get("accept-ranges")).toBe("bytes");
    expect(download.headers.get("last-modified")).toMatch(/GMT$/);
    expect(download.headers.get("etag")).toMatch(/^"[0-9a-f]{32}"$/);
    const ranged = await app.handle(
      new Request(`http://localhost/api/v1/submissions/${submission.id}/download`, { headers: { cookie, range: "bytes=0-9" } }),
    );
    expect(ranged.status).toBe(206);
    expect((await ranged.arrayBuffer()).byteLength).toBe(10);
  });

  test("submission and admin download metadata use the generated zip size", async () => {
    const { app, db } = await withApp();
    const register = await app.handle(
      new Request("http://localhost/api/v1/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_code: "meta-user", qq_id: "10008", password: "secret1", identity: "participant" }),
      }),
    );
    const cookie = register.headers.get("set-cookie") ?? "";
    const submission = await uploadChart(app, db, cookie, "Meta");
    const download = await app.handle(new Request(`http://localhost/api/v1/submissions/${submission.id}/download`, { headers: { cookie } }));
    const bytes = Buffer.from(await download.arrayBuffer());
    const meta = await app.handle(new Request(`http://localhost/api/v1/submissions/${submission.id}/download-metadata`, { headers: { cookie } }));
    expect(await meta.json()).toEqual({
      download_url: `/api/v1/submissions/${submission.id}/download`,
      file_name: "chart.zip",
      file_size: bytes.length,
      files: [],
    });

    const adminCookie = await login(app, "admin", "change-me-please");
    const managerMeta = await app.handle(new Request(`http://localhost/api/v1/submissions/${submission.id}/download-metadata`, { headers: { cookie: adminCookie } }));
    expect(await managerMeta.json()).toEqual({
      download_url: `/api/v1/submissions/${submission.id}/download`,
      file_name: "chart.zip",
      file_size: bytes.length,
      files: [],
    });
    const adminMeta = await app.handle(new Request(`http://localhost/api/v1/admin/submissions/${submission.id}/download-metadata`, { headers: { cookie: adminCookie } }));
    expect(await adminMeta.json()).toEqual({
      download_url: `/api/v1/admin/submissions/${submission.id}/download`,
      file_name: "chart.zip",
      file_size: bytes.length,
      files: [],
    });
    const batch = await app.handle(new Request(`http://localhost/api/v1/admin/submissions/download.zip?ids=${submission.id}`, { headers: { cookie: adminCookie } }));
    const batchBytes = Buffer.from(await batch.arrayBuffer());
    const batchMeta = await app.handle(new Request(`http://localhost/api/v1/admin/submissions/download-metadata?ids=${submission.id}`, { headers: { cookie: adminCookie } }));
    expect(await batchMeta.json()).toEqual({
      download_url: `/api/v1/admin/submissions/download.zip?ids=${submission.id}`,
      file_name: "submissions.zip",
      file_size: batchBytes.length,
      files: [],
    });
  });

  test("file downloads match Starlette multi-range, malformed range, and HEAD", async () => {
    const { app, db } = await withApp();
    const register = await app.handle(
      new Request("http://localhost/api/v1/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_code: "range-user", qq_id: "10009", password: "secret1", identity: "participant" }),
      }),
    );
    const cookie = register.headers.get("set-cookie") ?? "";
    const submission = await uploadChart(app, db, cookie, "Range");
    const downloadUrl = `http://localhost/api/v1/submissions/${submission.id}/download`;
    const download = await app.handle(new Request(downloadUrl, { headers: { cookie } }));
    const size = (await download.arrayBuffer()).byteLength;

    const multi = await app.handle(new Request(downloadUrl, { headers: { cookie, range: "bytes=0-9,20-29" } }));
    expect(multi.status).toBe(206);
    expect(multi.headers.get("content-type")).toMatch(/^multipart\/byteranges; boundary=/);
    const multiBody = Buffer.from(await multi.arrayBuffer()).toString("latin1");
    expect(multiBody).toContain("Content-Range: bytes 0-9/");
    expect(multiBody).toContain("Content-Range: bytes 20-29/");

    const malformed = await app.handle(new Request(downloadUrl, { headers: { cookie, range: "bytes=abc" } }));
    expect(malformed.status).toBe(400);
    expect(malformed.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await malformed.text()).toBe("Range header: range must be requested");

    const beyond = await app.handle(new Request(downloadUrl, { headers: { cookie, range: `bytes=${size}-` } }));
    expect(beyond.status).toBe(416);
    expect(beyond.headers.get("content-range")).toBe(`bytes */${size}`);
    expect(beyond.headers.get("content-type")).toBe("text/plain; charset=utf-8");

    const head = await app.handle(new Request(downloadUrl, { method: "HEAD", headers: { cookie } }));
    expect(head.status).toBe(405);
    expect(head.headers.get("allow")).toBe("GET");
    expect(head.headers.get("content-type")).toBe("application/json");

    await setPhase(db, "guess");
    const chart = db.query("SELECT id FROM guess_charts WHERE source_submission_id = ?").get(submission.id) as { id: number };
    const guessHead = await app.handle(new Request(`http://localhost/api/v1/guess-game/charts/${chart.id}/download`, { method: "HEAD" }));
    expect(guessHead.status).toBe(405);
    expect(guessHead.headers.get("allow")).toBe("GET");
    const guessMulti = await app.handle(new Request(`http://localhost/api/v1/guess-game/charts/${chart.id}/download`, { headers: { range: "bytes=0-9,20-29" } }));
    expect(guessMulti.status).toBe(206);
    expect(guessMulti.headers.get("content-type")).toMatch(/^multipart\/byteranges; boundary=/);

    const adminCookie = await login(app, "admin", "change-me-please");
    const adminUrl = `http://localhost/api/v1/admin/submissions/${submission.id}/download`;
    const adminMulti = await app.handle(new Request(adminUrl, { headers: { cookie: adminCookie, range: "bytes=0-9,20-29" } }));
    expect(adminMulti.status).toBe(206);
    expect(adminMulti.headers.get("content-type")).toMatch(/^multipart\/byteranges; boundary=/);
    const adminHead = await app.handle(new Request(adminUrl, { method: "HEAD", headers: { cookie: adminCookie } }));
    expect(adminHead.status).toBe(405);
    expect(adminHead.headers.get("allow")).toBe("GET");
    const batchHead = await app.handle(new Request("http://localhost/api/v1/admin/submissions/download.zip", { method: "HEAD", headers: { cookie: adminCookie } }));
    expect(batchHead.status).toBe(405);
    expect(batchHead.headers.get("allow")).toBe("DELETE");
    const guessBatchRange = await app.handle(new Request(`http://localhost/api/v1/guess-game/charts/download.zip?ids=${chart.id}`, { headers: { range: "bytes=0-9" } }));
    expect(guessBatchRange.status).toBe(200);
    expect(guessBatchRange.headers.get("accept-ranges")).toBeNull();

    const rulesDir = `${getSettings().assetsDir}/rules`;
    mkdirSync(rulesDir, { recursive: true });
    writeFileSync(`${rulesDir}/规则.pdf`, Buffer.from("%PDF-1.4 rule"));
    const rule = await app.handle(new Request("http://localhost/api/v1/assets/rule/download"));
    expect(rule.status).toBe(200);
    expect(rule.headers.get("content-disposition")).toBe("attachment; filename*=utf-8''%E8%A7%84%E5%88%99.pdf");
    const ruleMulti = await app.handle(new Request("http://localhost/api/v1/assets/rule/download", { headers: { range: "bytes=0-3,5-8" } }));
    expect(ruleMulti.status).toBe(206);
    expect(ruleMulti.headers.get("content-type")).toMatch(/^multipart\/byteranges; boundary=/);
    const ruleHead = await app.handle(new Request("http://localhost/api/v1/assets/rule/download", { method: "HEAD" }));
    expect(ruleHead.status).toBe(405);
    expect(ruleHead.headers.get("allow")).toBe("GET");

    const banlistDir = `${getSettings().assetsDir}/banlists`;
    mkdirSync(banlistDir, { recursive: true });
    writeFileSync(`${banlistDir}/名单.xlsx`, Buffer.from("xlsx"));
    const banlist = await app.handle(new Request("http://localhost/api/v1/assets/banlist/download"));
    expect(banlist.status).toBe(200);
    expect(banlist.headers.get("content-type")).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    expect(banlist.headers.get("content-disposition")).toBe("attachment; filename*=utf-8''%E5%90%8D%E5%8D%95.xlsx");
    const banlistMulti = await app.handle(new Request("http://localhost/api/v1/assets/banlist/download", { headers: { range: "bytes=0-1,2-3" } }));
    expect(banlistMulti.status).toBe(206);
  });

  test("guess batch outer zip matches zipstream flags and omits the unicode path extra field", async () => {
    const { app, db } = await withApp();
    const register = await app.handle(
      new Request("http://localhost/api/v1/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_code: "batch-user", qq_id: "10010", password: "secret1", identity: "participant" }),
      }),
    );
    const cookie = register.headers.get("set-cookie") ?? "";
    const submission = await uploadChart(app, db, cookie, "Valid");
    await setPhase(db, "guess");
    const chart = db.query("SELECT id FROM guess_charts WHERE source_submission_id = ?").get(submission.id) as { id: number };
    const batch = await app.handle(new Request(`http://localhost/api/v1/guess-game/charts/download.zip?ids=${chart.id}`));
    expect(batch.status).toBe(200);
    const bytes = Buffer.from(await batch.arrayBuffer());
    const local = localZipHeader(bytes);
    expect(local.flag).toBe(2056);
    expect(local.extraLen).toBe(0);
    expect(local.extra.includes(Buffer.from([0x75, 0x70]))).toBe(false);
    const member = zipMembers(bytes)[0];
    expect(member?.flag).toBe(2056);
    expect(member?.extraLen).toBe(0);
    const meta = await app.handle(new Request(`http://localhost/api/v1/guess-game/charts/download-metadata?ids=${chart.id}`));
    expect(await meta.json()).toMatchObject({ file_name: "guess-charts.zip", file_size: bytes.length, files: [] });
  });

  test("banlist csv, batch report attributes, and encoded batch metadata urls match Python", async () => {
    const { app, db } = await withApp();
    const banlistDir = `${getSettings().assetsDir}/banlists`;
    mkdirSync(banlistDir, { recursive: true });
    writeFileSync(`${banlistDir}/名单.csv`, "song,artist\nA,B\n");
    const csv = await app.handle(new Request("http://localhost/api/v1/assets/banlist/download"));
    expect(csv.status).toBe(200);
    expect(csv.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    const csvRange = await app.handle(new Request("http://localhost/api/v1/assets/banlist/download", { headers: { range: "bytes=0-3" } }));
    expect(csvRange.status).toBe(206);
    expect(csvRange.headers.get("content-type")).toBe("text/csv; charset=utf-8");

    const register = await app.handle(
      new Request("http://localhost/api/v1/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_code: "report-user", qq_id: "10011", password: "secret1", identity: "participant" }),
      }),
    );
    const cookie = register.headers.get("set-cookie") ?? "";
    const submission = await uploadChart(app, db, cookie, "Valid");
    await setPhase(db, "guess");
    const chart = db.query("SELECT id FROM guess_charts WHERE source_submission_id = ?").get(submission.id) as { id: number };
    const missingId = chart.id + 99999;
    const batch = await app.handle(new Request(`http://localhost/api/v1/guess-game/charts/download.zip?ids=${chart.id},${missingId}`));
    expect(batch.status).toBe(200);
    const report = zipMembers(Buffer.from(await batch.arrayBuffer())).find((member) => member.name === "_下载报告.txt");
    expect(report?.externalAttr).toBe(25165824);

    const guessMeta = await app.handle(new Request(`http://localhost/api/v1/guess-game/charts/download-metadata?ids=${chart.id},${missingId}`));
    expect(await guessMeta.json()).toMatchObject({
      download_url: `/api/v1/guess-game/charts/download.zip?ids=${chart.id}%2C${missingId}`,
    });

    db.query("UPDATE events SET is_current = 0 WHERE is_current = 1").run();
    const now = "2026-01-02 03:04:05.000000";
    db.query("INSERT INTO events (name, slug, is_current, created_at, updated_at) VALUES ('Next', 'zppz-next', 1, ?, ?)").run(now, now);
    const archiveMeta = await app.handle(new Request(`http://localhost/api/v1/guess-archive/charts/download-metadata?ids=${chart.id},${missingId}`));
    expect(await archiveMeta.json()).toMatchObject({
      download_url: `/api/v1/guess-archive/charts/download.zip?ids=${chart.id}%2C${missingId}`,
    });
  });

  test("file ETags match Starlette str(st_mtime) and CORS Vary includes Origin", async () => {
    const { app } = await withApp();
    const rulesDir = `${getSettings().assetsDir}/rules`;
    const banlistDir = `${getSettings().assetsDir}/banlists`;
    mkdirSync(rulesDir, { recursive: true });
    mkdirSync(banlistDir, { recursive: true });
    for (const name of readdirSync(rulesDir)) rmSync(`${rulesDir}/${name}`);
    for (const name of readdirSync(banlistDir)) rmSync(`${banlistDir}/${name}`);
    const rulePdf = `${rulesDir}/规则.pdf`;
    const ruleVariant = `${rulesDir}/规则.csv.pdf`;
    const banlistCsv = `${banlistDir}/名单.csv`;
    writeFileSync(rulePdf, "%PDF-1.4 rule\n");
    writeFileSync(ruleVariant, "%PDF-1.4 csv-variant\n");
    writeFileSync(banlistCsv, "song,artist\nA,B\n");
    utimesSync(rulePdf, 1_700_000_000, 1_700_000_000);
    setMtimeNs(ruleVariant, 1_700_000_000_123_456_789n);
    setMtimeNs(banlistCsv, 1_798_083_541_659_568_038n);

    const pdf = await app.handle(new Request("http://localhost/api/v1/assets/rule/download"));
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get("etag")).toBe(starletteEtag(ruleVariant));
    const pdfView = await app.handle(new Request("http://localhost/api/v1/assets/rule/view"));
    expect(pdfView.status).toBe(200);
    expect(pdfView.headers.get("etag")).toBe(starletteEtag(ruleVariant));
    const pdfAgain = await app.handle(new Request("http://localhost/api/v1/assets/rule/download", { headers: { "if-none-match": pdf.headers.get("etag") ?? "" } }));
    expect(pdfAgain.status).toBe(200);
    expect(pdfAgain.headers.get("etag")).toBe(starletteEtag(ruleVariant));

    const banlist = await app.handle(new Request("http://localhost/api/v1/assets/banlist/download"));
    expect(banlist.status).toBe(200);
    expect(banlist.headers.get("etag")).toBe(starletteEtag(banlistCsv));
    const ranged = await app.handle(new Request("http://localhost/api/v1/assets/banlist/download", { headers: { range: "bytes=0-3" } }));
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get("etag")).toBe(starletteEtag(banlistCsv));
    expect(pdf.headers.get("vary")).toBe("Origin");
    expect(banlist.headers.get("vary")).toBe("Origin");

    const bootstrap = await app.handle(new Request("http://localhost/api/v1/bootstrap", { headers: { origin: "http://localhost:3000" } }));
    expect(bootstrap.headers.get("vary")).toBe("Cookie, Origin");
  });

  test("gzip SPA Vary order, missing asset 404, and session cookies stay functional", async () => {
    const { app } = await withApp();
    const index = await app.handle(new Request("http://localhost/", { headers: { "accept-encoding": "gzip" } }));
    expect(index.status).toBe(200);
    expect(index.headers.get("content-encoding")).toBe("gzip");
    expect(index.headers.get("vary")).toBe("Accept-Encoding, Origin");
    const spa = await app.handle(new Request("http://localhost/login", { headers: { "accept-encoding": "gzip" } }));
    expect(spa.status).toBe(200);
    expect(spa.headers.get("content-encoding")).toBe("gzip");
    expect(spa.headers.get("vary")).toBe("Accept-Encoding, Origin");

    const missing = await app.handle(new Request("http://localhost/assets/does-not-exist.js"));
    expect(missing.status).toBe(404);
    expect(missing.headers.get("content-type")).toBe("application/json");
    expect(await missing.json()).toEqual({ detail: "Not Found" });

    const loginResponse = await app.handle(
      new Request("http://localhost/api/v1/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_code: "admin", password: "change-me-please" }),
      }),
    );
    const loginCookie = loginResponse.headers.get("set-cookie") ?? "";
    const session = cookieParts(loginCookie);
    expect(session.name).toBe("zppz_session");
    expect(session.value.length).toBeGreaterThan(0);
    expect(session.attrs).toContain("httponly");
    expect(session.attrs).toContain("max-age=604800");
    expect(session.attrs).toContain("path=/");
    expect(session.attrs).toContain("samesite=lax");
    expect((await app.handle(new Request("http://localhost/api/v1/auth/me", { headers: { cookie: loginCookie } }))).status).toBe(200);
    const logout = await app.handle(new Request("http://localhost/api/v1/auth/logout", { method: "POST", headers: { cookie: loginCookie } }));
    const logoutCookie = cookieParts(logout.headers.get("set-cookie") ?? "");
    expect(logoutCookie.name).toBe("zppz_session");
    expect(logoutCookie.attrs).toContain("max-age=0");
    expect(logoutCookie.attrs).toContain("httponly");
    expect(logoutCookie.attrs).toContain("path=/");
    expect((await app.handle(new Request("http://localhost/api/v1/auth/me", { headers: { cookie: loginCookie } }))).status).toBe(401);
  });

  test("the assets directory returns 404 for GET and HEAD", async () => {
    const { app } = await withApp();
    const get = await app.handle(new Request("http://localhost/assets/"));
    expect(get.status).toBe(404);
    expect(get.headers.get("content-type")).toBe("application/json");
    expect(await get.json()).toEqual({ detail: "Not Found" });
    const head = await app.handle(new Request("http://localhost/assets/", { method: "HEAD" }));
    expect(head.status).toBe(404);
    expect(head.headers.get("content-type")).toBe("application/json");
    expect(await head.text()).toBe("");
  });

  test("unauthenticated requests without a body return 401 before validation", async () => {
    const { app } = await withApp();
    for (const [method, path] of [
      ["POST", "/api/v1/submissions"],
      ["POST", "/api/v1/admin/reset"],
      ["PUT", "/api/v1/auth/me"],
    ] as Array<[string, string]>) {
      const response = await app.handle(new Request(`http://localhost${path}`, { method }));
      expect(response.status).toBe(401);
      expect(response.headers.get("content-type")).toBe("application/json");
      expect(await response.json()).toEqual({ detail: "请先登录" });
    }
    for (const [method, path] of [
      ["POST", "/api/v1/admin/reset"],
      ["PUT", "/api/v1/auth/me"],
    ] as Array<[string, string]>) {
      const response = await app.handle(
        new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: "{}" }),
      );
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ detail: "请先登录" });
    }

    const admin = await login(app, "admin", "change-me-please");
    const reset = await app.handle(new Request("http://localhost/api/v1/admin/reset", { method: "POST", headers: { cookie: admin } }));
    expect(reset.status).toBe(422);
    expect(((await reset.json()) as { detail: Array<{ type: string; loc: unknown[]; msg: string; input?: unknown }> }).detail[0]).toMatchObject({
      type: "missing",
      loc: ["body"],
      msg: "Field required",
      input: null,
    });
    const me = await app.handle(new Request("http://localhost/api/v1/auth/me", { method: "PUT", headers: { cookie: admin } }));
    expect(me.status).toBe(422);
    expect(((await me.json()) as { detail: Array<{ type: string; loc: unknown[]; msg: string; input?: unknown }> }).detail[0]).toMatchObject({
      type: "missing",
      loc: ["body"],
      msg: "Field required",
      input: null,
    });
    const registered = await app.handle(
      new Request("http://localhost/api/v1/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_code: "body-order", qq_id: "10012", password: "secret1", identity: "participant" }),
      }),
    );
    expect(registered.status).toBe(201);
    const participant = registered.headers.get("set-cookie") ?? "";
    const submission = await app.handle(new Request("http://localhost/api/v1/submissions", { method: "POST", headers: { cookie: participant } }));
    expect(submission.status).toBe(422);
    expect(((await submission.json()) as { detail: Array<{ type: string; loc: unknown[]; msg: string; input?: unknown }> }).detail[0]).toMatchObject({
      type: "missing",
      loc: ["body", "file"],
      msg: "Field required",
      input: null,
    });
  });

  test("error responses send Vary Origin", async () => {
    const { app, dir } = await withApp();
    const unauthorized = await app.handle(new Request("http://localhost/api/v1/auth/me"));
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get("vary")).toBe("Origin");

    const wrongPassword = await app.handle(
      new Request("http://localhost/api/v1/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_code: "admin", password: "wrong-password" }),
      }),
    );
    expect(wrongPassword.status).toBe(401);
    expect(wrongPassword.headers.get("vary")).toBe("Origin");

    const invalidJson = await app.handle(
      new Request("http://localhost/api/v1/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{",
      }),
    );
    expect(invalidJson.status).toBe(422);
    expect(invalidJson.headers.get("vary")).toBe("Origin");

    const missingField = await app.handle(
      new Request("http://localhost/api/v1/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(missingField.status).toBe(422);
    expect(missingField.headers.get("vary")).toBe("Origin");

    for (const name of readdirSync(join(dir, "assets", "rules"))) rmSync(join(dir, "assets", "rules", name));
    for (const name of readdirSync(join(dir, "assets", "banlists"))) rmSync(join(dir, "assets", "banlists", name));
    const missingRule = await app.handle(new Request("http://localhost/api/v1/assets/rule/download"));
    expect(missingRule.status).toBe(404);
    expect(missingRule.headers.get("vary")).toBe("Origin");
    const missingBanlist = await app.handle(new Request("http://localhost/api/v1/assets/banlist/download"));
    expect(missingBanlist.status).toBe(404);
    expect(missingBanlist.headers.get("vary")).toBe("Origin");

    const cookie = await login(app, "admin", "change-me-please");
    const missingDownload = await app.handle(new Request("http://localhost/api/v1/submissions/999999/download", { headers: { cookie } }));
    expect(missingDownload.status).toBe(404);
    expect(missingDownload.headers.get("vary")).toBe("Origin");

    const putHealth = await app.handle(new Request("http://localhost/health", { method: "PUT" }));
    expect(putHealth.headers.get("vary")).toBe("Origin");

    const gzipIndex = await app.handle(new Request("http://localhost/", { headers: { "accept-encoding": "gzip" } }));
    expect(gzipIndex.headers.get("vary")).toBe("Accept-Encoding, Origin");
  });

  test("PUT /health and other wrong methods on known paths return Python 405", async () => {
    const { app } = await withApp();
    const putHealth = await app.handle(new Request("http://localhost/health", { method: "PUT" }));
    expect(putHealth.status).toBe(405);
    expect(putHealth.headers.get("allow")).toBe("GET");
    expect(putHealth.headers.get("content-type")).toBe("application/json");
    expect(await putHealth.json()).toEqual({ detail: "Method Not Allowed" });

    const putLogin = await app.handle(new Request("http://localhost/api/v1/auth/login", { method: "PUT" }));
    expect(putLogin.status).toBe(405);
    expect(putLogin.headers.get("allow")).toBe("POST");
    expect(await putLogin.json()).toEqual({ detail: "Method Not Allowed" });

    const putUnknownApi = await app.handle(new Request("http://localhost/api/v1/does-not-exist", { method: "PUT" }));
    expect(putUnknownApi.status).toBe(405);
    expect(putUnknownApi.headers.get("allow")).toBe("GET");

    const putAsset = await app.handle(new Request("http://localhost/assets/does-not-exist.js", { method: "PUT" }));
    expect(putAsset.status).toBe(405);
    expect(putAsset.headers.get("allow")).toBe("GET, HEAD");
  });

  test("successful admin reset clears contest data and the session cookie", async () => {
    const { app, db } = await withApp();
    const event = db.query("SELECT id, name, slug FROM events WHERE is_current = 1").get() as { id: number; name: string; slug: string };
    const admin = db.query("SELECT id FROM users WHERE user_code = 'admin'").get() as { id: number };
    const now = "2026-01-02 03:04:05.000000";
    db.query(
      "INSERT INTO songs (event_id, submitted_by_id, song_name, artist, song_type, remark, created_at, updated_at) VALUES (?, ?, 'Song', 'Artist', 'A', '', ?, ?)",
    ).run(event.id, admin.id, now, now);
    const song = db.query("SELECT id FROM songs ORDER BY id DESC LIMIT 1").get() as { id: number };
    db.query(
      "INSERT INTO draw_assignments (event_id, assigned_to_id, song_id, status, draw_kind, created_at, updated_at) VALUES (?, ?, ?, 'active', 'auto', ?, ?)",
    ).run(event.id, admin.id, song.id, now, now);
    const assignment = db.query("SELECT id FROM draw_assignments ORDER BY id DESC LIMIT 1").get() as { id: number };
    db.query(
      "INSERT INTO swap_rounds (event_id, round_number, starts_at, ends_at, round_kind, status, random_seed, created_at, updated_at) VALUES (?, 1, ?, ?, 'manual', 'open', 'seed', ?, ?)",
    ).run(event.id, now, now, now, now);
    const round = db.query("SELECT id FROM swap_rounds ORDER BY id DESC LIMIT 1").get() as { id: number };
    db.query("INSERT INTO swap_requests (round_id, user_id, status, error_message, created_at, updated_at) VALUES (?, ?, 'pending', '', ?, ?)").run(
      round.id,
      admin.id,
      now,
      now,
    );
    const request = db.query("SELECT id FROM swap_requests ORDER BY id DESC LIMIT 1").get() as { id: number };
    db.query("INSERT INTO swap_request_items (request_id, original_assignment_id, position, created_at, updated_at) VALUES (?, ?, 1, ?, ?)").run(
      request.id,
      assignment.id,
      now,
      now,
    );

    const cookie = await login(app, "admin", "change-me-please");
    const reset = await app.handle(
      new Request("http://localhost/api/v1/admin/reset", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ confirmation: "清除全部数据" }),
      }),
    );
    expect(reset.status).toBe(200);
    const payload = (await reset.json()) as { message: string; event_id: number; event_name: string; event_slug: string };
    expect(payload.message).toBe("全部数据已清除，当前赛事已重置为报名阶段");
    expect(payload.event_id).toBe(event.id);
    expect(payload.event_name).toBe(event.name);
    expect(payload.event_slug).toBe(event.slug);
    const cleared = cookieParts(reset.headers.get("set-cookie") ?? "");
    expect(cleared.name).toBe("zppz_session");
    expect(cleared.attrs).toContain("max-age=0");
    expect(cleared.attrs).toContain("httponly");
    expect(cleared.attrs).toContain("path=/");
    expect((await app.handle(new Request("http://localhost/api/v1/auth/me", { headers: { cookie } }))).status).toBe(401);
    expect((db.query("SELECT COUNT(*) AS n FROM songs").get() as { n: number }).n).toBe(0);
    expect((db.query("SELECT COUNT(*) AS n FROM draw_assignments").get() as { n: number }).n).toBe(0);
    expect((db.query("SELECT COUNT(*) AS n FROM swap_request_items").get() as { n: number }).n).toBe(0);
    expect((db.query("SELECT COUNT(*) AS n FROM user_sessions").get() as { n: number }).n).toBe(0);
    expect((db.query("SELECT manual_phase FROM event_settings WHERE event_id = ?").get(event.id) as { manual_phase: string }).manual_phase).toBe("registration");
    expect(db.query("SELECT id FROM users WHERE user_code = 'admin'").get()).toBeTruthy();
  });

  test("download confirmation cookie keeps name, value, lifetime, and path", async () => {
    const { app, db } = await withApp();
    const register = await app.handle(
      new Request("http://localhost/api/v1/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_code: "cookie-user", qq_id: "10011", password: "secret1", identity: "participant" }),
      }),
    );
    const cookie = register.headers.get("set-cookie") ?? "";
    const submission = await uploadChart(app, db, cookie, "Cookie");
    await setPhase(db, "guess");
    const chart = db.query("SELECT id FROM guess_charts WHERE source_submission_id = ?").get(submission.id) as { id: number };
    const token = "a".repeat(32);
    const zip = await app.handle(new Request(`http://localhost/api/v1/guess-game/charts/download.zip?ids=${chart.id}&download_token=${token}`));
    expect(zip.status).toBe(200);
    const confirmation = cookieParts(zip.headers.get("set-cookie") ?? "");
    expect(confirmation.name).toBe(`zppz_download_${token}`);
    expect(confirmation.value).toBe("1");
    expect(confirmation.attrs).toContain("max-age=300");
    expect(confirmation.attrs).toContain("path=/");
    expect(confirmation.attrs).toContain("samesite=lax");
    expect(confirmation.attrs).not.toContain("httponly");
    expect(confirmation.attrs).not.toContain("secure");
  });

  test("session and download cookies set Secure when configured", async () => {
    process.env.SECURE_COOKIES = "true";
    resetSettingsCache();
    const { app, db } = await withApp();
    const loginResponse = await app.handle(
      new Request("http://localhost/api/v1/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_code: "admin", password: "change-me-please" }),
      }),
    );
    expect(cookieParts(loginResponse.headers.get("set-cookie") ?? "").attrs).toContain("secure");
    const register = await app.handle(
      new Request("http://localhost/api/v1/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_code: "secure-user", qq_id: "10012", password: "secret1", identity: "participant" }),
      }),
    );
    const cookie = register.headers.get("set-cookie") ?? "";
    const submission = await uploadChart(app, db, cookie, "Secure");
    await setPhase(db, "guess");
    const chart = db.query("SELECT id FROM guess_charts WHERE source_submission_id = ?").get(submission.id) as { id: number };
    const token = "b".repeat(32);
    const zip = await app.handle(new Request(`http://localhost/api/v1/guess-game/charts/download.zip?ids=${chart.id}&download_token=${token}`));
    expect(cookieParts(zip.headers.get("set-cookie") ?? "").attrs).toContain("secure");
  });
});
