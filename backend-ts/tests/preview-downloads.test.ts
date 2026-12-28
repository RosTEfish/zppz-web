import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Database } from "bun:sqlite";
import JSZip from "jszip";
import { utcNowSqlite } from "../src/core/time.ts";
import { getRow } from "../src/db/client.ts";
import { checkPreviewAssets, ensurePreviewBundle } from "../src/modules/preview/service.ts";
import { migrateExtractedCharts } from "../src/modules/storage/chartMigration.ts";
import { MAX_BATCH_FILES } from "../src/modules/storage/downloads.ts";
import { getObjectStore } from "../src/modules/storage/objectStorage.ts";
import { processNextJob } from "../src/modules/submissions/processing.ts";
import { addSong, call, chartZip, createIntent, loginAdmin, register, setPhase, setup, teardown, uploadThroughIntent, useFakeR2, type FakeObjectStore } from "./helpers.ts";

afterEach(teardown);

async function submitted(options: { r2?: boolean; zip?: Buffer } = {}) {
  const context = await setup();
  const cookie = await register(context.app, "uploader");
  const songId = await addSong(context.app, cookie, "Preview Song");
  setPhase(context.db, "submission_1");
  const r2 = options.r2 ? useFakeR2() : undefined;
  await uploadThroughIntent(context.app, cookie, options.zip ?? (await chartZip("Chart", { video: true })), { song_id: songId }, r2);
  await processNextJob();
  const row = getRow(context.db, "SELECT * FROM submissions")!;
  return { ...context, cookie, r2: r2 as FakeObjectStore, row };
}

/** Insert a pre-migration submission whose storage path is the original archive. */
async function addLegacy(db: Database, write: (key: string, data: Buffer) => void, title: string) {
  const eventId = Number(getRow(db, "SELECT id FROM events WHERE is_current = 1")!.id);
  const userId = Number(getRow(db, "SELECT id FROM users WHERE user_code = 'admin'")!.id);
  const key = `events/${eventId}/submissions/${title}/source/${title}.zip`;
  const publicKey = `events/${eventId}/submissions/${title}/public/${title}.zip`;
  const payload = await chartZip(title);
  write(key, payload);
  write(publicKey, payload);
  const now = utcNowSqlite();
  const id = Number(
    db
      .query(
        `INSERT INTO submissions (event_id, user_id, source_song_id, source_kind, track, file_name, storage_path, public_storage_path, public_file_size, public_package_status, public_package_message, file_size, review_status, review_note, created_at, updated_at)
         VALUES (?, ?, NULL, 'exhibition', 'exhibition', ?, ?, ?, ?, 'ready', '', ?, 'approved', '', ?, ?)`,
      )
      .run(eventId, userId, `${title}.zip`, key, publicKey, payload.length, payload.length, now, now).lastInsertRowid,
  );
  return { id, eventId, key, publicKey, payload };
}

function addChart(db: Database, eventId: number, submissionId: number, title: string, slot = "4"): number {
  const now = utcNowSqlite();
  return Number(
    db
      .query(
        `INSERT INTO guess_charts (event_id, title, author, designer, level, lane, guess_group_key, source_submission_type, source_submission_id, source_level_slot, storage_path, cover_path, is_self_selected, plays, created_at, updated_at)
         VALUES (?, ?, 'Artist', '', '13', 'exhibition', ?, 'exhibition', ?, ?, '', '', 0, 0, ?, ?)`,
      )
      .run(eventId, title, title, submissionId, slot, now, now).lastInsertRowid,
  );
}

describe("previews", () => {
  test("R2 previews link straight to the extracted members", async () => {
    const { app, db, cookie, r2, row } = await submitted({ r2: true });
    const manifest = (await (await call(app, "GET", `/api/v1/submissions/${row.id}/preview-manifest`, { cookie })).json()) as { status: string; assets: Record<string, string> };
    expect(manifest.status).toBe("ready");
    const types: Record<string, string> = {};
    for (const [name, url] of Object.entries(manifest.assets)) {
      const parsed = new URL(url);
      expect(parsed.host).toBe("r2.example");
      expect(parsed.pathname).toContain("/members/");
      expect(r2.objects.has(decodeURIComponent(parsed.pathname.slice(1)))).toBe(true);
      types[name] = parsed.searchParams.get("type")!;
    }
    expect(types).toEqual({ maidata_url: "text/plain; charset=utf-8", track_url: "audio/mpeg", background_url: "image/png", video_url: "video/mp4" });
    expect(await getObjectStore().listKeys(`events/${row.event_id}/preview/`)).toEqual([]);
    expect(getRow(db, "SELECT COUNT(*) AS n FROM storage_deletions")!.n).toBe(0);
  });

  test("formats the player cannot read are marked unsupported", async () => {
    const { db, row } = await submitted({ zip: await chartZip("Webp", { background: "webp" }) });
    const bundle = getRow(db, "SELECT * FROM preview_bundles WHERE source_id = ?", row.id)!;
    expect(bundle).toMatchObject({ status: "unsupported", error_code: "unsupported_format", maidata_key: null });
    expect(String(bundle.error_message)).toContain("bg.webp");
    expect(getRow(db, "SELECT status FROM submission_processing_jobs")!.status).toBe("completed");
  });

  test("rebuilding a legacy preview deletes the previous copies", async () => {
    const { db, dir } = await setup();
    const legacy = await addLegacy(db, (key, data) => (mkdirSync(dirname(join(dir, key)), { recursive: true }), writeFileSync(join(dir, key), data)), "legacy");
    const source = { eventId: legacy.eventId, sourceType: "submission", sourceId: legacy.id, sourceStoragePath: legacy.key, force: true };
    const first = await ensurePreviewBundle(db, source);
    expect(first.status).toBe("ready");
    const second = await ensurePreviewBundle(db, source);
    expect(second.maidata_key).not.toBe(first.maidata_key);
    expect(existsSync(join(dir, String(second.maidata_key)))).toBe(true);
    expect(db.query("SELECT object_key FROM storage_deletions ORDER BY object_key").all()).toEqual(
      [first.background_key, first.maidata_key, first.track_key].map((object_key) => ({ object_key })) as never,
    );
  });

  test("the R2 preview check rejects unreachable and insecure URLs", async () => {
    await setup();
    useFakeR2();
    const url = "https://r2.example/a";
    const assets = { maidata_url: url, track_url: url, background_url: url };
    const fetchSpy = spyOn(globalThis, "fetch");
    try {
      fetchSpy.mockImplementation((async () => new Response("x", { status: 206 })) as never);
      await checkPreviewAssets(assets);
      await expect(checkPreviewAssets({ ...assets, track_url: "http://r2.example/a" })).rejects.toThrow("https");
      fetchSpy.mockImplementation((async () => new Response("x", { status: 403 })) as never);
      await expect(checkPreviewAssets(assets)).rejects.toThrow("403");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("migrating legacy charts keeps the new preview playable", async () => {
    const { db, dir } = await setup();
    const legacy = await addLegacy(db, (key, data) => (mkdirSync(dirname(join(dir, key)), { recursive: true }), writeFileSync(join(dir, key), data)), "migrate");
    const old = await ensurePreviewBundle(db, { eventId: legacy.eventId, sourceType: "submission", sourceId: legacy.id, sourceStoragePath: legacy.key });
    expect((await migrateExtractedCharts(db, { dryRun: false })).migrated).toBe(1);
    const bundle = getRow(db, "SELECT * FROM preview_bundles WHERE source_id = ?", legacy.id)!;
    expect(bundle.status).toBe("ready");
    for (const field of ["maidata_key", "track_key", "background_key"]) {
      expect(String(bundle[field])).toContain("/members/");
      expect(existsSync(join(dir, String(bundle[field])))).toBe(true);
    }
    expect(existsSync(join(dir, String(old.maidata_key)))).toBe(false);
    expect(existsSync(join(dir, legacy.key))).toBe(false);
  });

  test("presigned R2 uploads sign the content type and carry no checksum", async () => {
    await setup({ OBJECT_STORAGE_BACKEND: "r2", R2_ACCOUNT_ID: "account", R2_BUCKET_NAME: "bucket", R2_ACCESS_KEY_ID: "key", R2_SECRET_ACCESS_KEY: "secret" });
    const url = new URL(await getObjectStore().createUploadUrl("id", "application/zip", "pending/a.zip"));
    expect([...url.searchParams.keys()].filter((name) => name.toLowerCase().includes("checksum"))).toEqual([]);
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("content-type;host");
  });
});

describe("downloads", () => {
  const token = "a".repeat(32);

  test("batches share one copy per source, report skips and match their metadata size", async () => {
    const { app, db, dir } = await setup();
    setPhase(db, "guess");
    const legacy = await addLegacy(db, (key, data) => (mkdirSync(dirname(join(dir, key)), { recursive: true }), writeFileSync(join(dir, key), data)), "batch");
    const ids = [addChart(db, legacy.eventId, legacy.id, "First"), addChart(db, legacy.eventId, legacy.id, "Second", "5"), 9999];
    const response = await call(app, "GET", `/api/v1/guess-game/charts/download.zip?ids=${ids.join(",")}&download_token=${token}`);
    expect(response.status).toBe(200);
    expect(response.headers.get("set-cookie")).toContain(`zppz_download_${token}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    const zip = await JSZip.loadAsync(bytes);
    const names = Object.keys(zip.files);
    expect(names).toHaveLength(2);
    expect(Buffer.from(await zip.file(names[0]!)!.async("uint8array")).equals(legacy.payload)).toBe(true);
    const report = await zip.file("_下载报告.txt")!.async("string");
    expect(report).toContain("已去重");
    expect(report).toContain("9999");
    const metadata = (await (await call(app, "GET", `/api/v1/guess-game/charts/download-metadata?ids=${ids.join(",")}`)).json()) as { file_size: number };
    expect(metadata.file_size).toBe(bytes.length);
  });

  test("failed downloads never set the confirmation cookie", async () => {
    const { app, db } = await setup();
    setPhase(db, "guess");
    const legacy = await addLegacy(db, () => undefined, "missing");
    const chart = addChart(db, legacy.eventId, legacy.id, "Missing");
    const admin = await loginAdmin(app);
    for (const path of [
      `/api/v1/guess-game/charts/${chart}/download`,
      `/api/v1/guess-game/charts/download.zip?ids=${chart}`,
      `/api/v1/admin/submissions/download.zip?ids=${legacy.id}`,
    ]) {
      const response = await call(app, "GET", `${path}${path.includes("?") ? "&" : "?"}download_token=${token}`, { cookie: admin });
      expect([path, response.status]).toEqual([path, 404]);
      expect(response.headers.get("set-cookie")).toBeNull();
    }
  });

  test("batch selections allow 500 charts and refuse 501", async () => {
    const { app, db } = await setup();
    setPhase(db, "guess");
    const ids = (count: number) => Array.from({ length: count }, (_, index) => index + 1000).join(",");
    expect(MAX_BATCH_FILES).toBe(500);
    expect((await call(app, "GET", `/api/v1/guess-game/charts/download.zip?ids=${ids(500)}`)).status).toBe(404);
    expect((await call(app, "GET", `/api/v1/guess-game/charts/download.zip?ids=${ids(501)}`)).status).toBe(413);
  });

  test("R2 legacy archives redirect, extracted charts are packed", async () => {
    const { app, db, cookie, r2, row } = await submitted({ r2: true });
    const legacy = await addLegacy(db, (key, data) => r2.objects.set(key, { data, contentType: "application/zip" }), "legacy");
    const legacyChart = addChart(db, legacy.eventId, legacy.id, "Legacy");
    setPhase(db, "guess");

    const redirect = await call(app, "GET", `/api/v1/guess-game/charts/${legacyChart}/download`);
    expect(redirect.status).toBe(307);
    expect(redirect.headers.get("location")).toStartWith(`https://r2.example/${legacy.publicKey}`);
    const metadata = (await (await call(app, "GET", `/api/v1/guess-game/charts/download-metadata?ids=${legacyChart}`)).json()) as { files: Array<{ download_url: string; file_size: number }> };
    expect(metadata.files).toHaveLength(1);
    expect(metadata.files[0]!.file_size).toBe(legacy.payload.length);

    const original = await call(app, "GET", `/api/v1/submissions/${row.id}/download`, { cookie });
    expect(original.status).toBe(200);
    const zip = await JSZip.loadAsync(await original.arrayBuffer());
    expect(Object.keys(zip.files).sort()).toEqual(["folder/bg.png", "folder/maidata.txt", "folder/pv.mp4", "folder/track.mp3"]);
  });

  test("a running server accepts uploads, sends chart ZIPs with their length and streams batches", async () => {
    const { app, db, row, cookie } = await submitted();
    app.listen({ port: 0, hostname: "127.0.0.1" });
    try {
      const base = `http://127.0.0.1:${app.server!.port}`;
      const payload = await chartZip("Socket");
      const created = await createIntent(app, cookie, payload, { submission_id: row.id });
      const intent = (await created.json()) as { id: string; upload_url: string };
      const sent = await fetch(`${base}${intent.upload_url}`, { method: "PUT", headers: { cookie, "content-type": "application/zip" }, body: new Uint8Array(payload) });
      expect(sent.status).toBe(204);
      expect((await fetch(`${base}/api/v1/submissions/upload-intents/${intent.id}/complete`, { method: "POST", headers: { cookie } })).status).toBe(200);
      await processNextJob();
      expect(getRow(db, "SELECT title FROM guess_charts")!.title).toBe("Socket");

      const single = await fetch(`${base}/api/v1/submissions/${row.id}/download`, { headers: { cookie } });
      const bytes = await single.arrayBuffer();
      expect(Number(single.headers.get("content-length"))).toBe(bytes.byteLength);
      const partial = await fetch(`${base}/api/v1/submissions/${row.id}/download`, { headers: { cookie, range: "bytes=0-3" } });
      expect(partial.status).toBe(206);
      expect(Buffer.from(await partial.arrayBuffer()).toString("latin1")).toBe("PK\u0003\u0004");
      const admin = await loginAdmin(app);
      const batch = await fetch(`${base}/api/v1/admin/submissions/download.zip?ids=${row.id}`, { headers: { cookie: admin } });
      expect(Object.keys((await JSZip.loadAsync(await batch.arrayBuffer())).files)).toHaveLength(1);
    } finally {
      await app.stop(true);
    }
  });
});
