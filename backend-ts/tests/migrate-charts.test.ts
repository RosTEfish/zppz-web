import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { resetSettingsCache } from "../src/core/config.ts";
import { closeDb, openDatabase, setDb } from "../src/db/client.ts";
import { prepareDatabase } from "../src/db/prepare.ts";
import { utcNowSqlite } from "../src/core/time.ts";
import { migrateExtractedCharts } from "../src/modules/storage/chartMigration.ts";
import { isExtractedStorage, verifyExtractedChart } from "../src/modules/storage/chartStorage.ts";
import { buildZip } from "../src/modules/storage/downloads.ts";
import { resetObjectStore } from "../src/modules/storage/objectStorage.ts";

const TRACK_MP3 = Buffer.concat([Buffer.from("FFFB9064", "hex"), Buffer.alloc(413), Buffer.from("FFFB9064", "hex"), Buffer.alloc(413)]);

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "zppz-migrate-"));
  process.env.DATA_DIR = dir;
  process.env.DATABASE_URL = `sqlite:///${join(dir, "app.db")}`;
  process.env.ADMIN_SEED_PASSWORD = "change-me-please";
  process.env.ADMIN_SEED_CODE = "admin";
  process.env.SECRET_KEY = "test-secret-key-value";
  process.env.WEBHOOK_SIGNING_MASTER_KEY = "test-webhook-signing-key";
  process.env.PREVIEW_ENABLED = "false";
  resetSettingsCache();
  resetObjectStore();
  const db = openDatabase(join(dir, "app.db"));
  setDb(db);
  await prepareDatabase(db);
  return { db, dir };
}

async function chartZip(title: string): Promise<Buffer> {
  const cover = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#2374d8" } }).png().toBuffer();
  return await buildZip([
    { name: "folder/maidata.txt", data: Buffer.from(`&title=${title}\n&artist=Artist\n&lv_4=13\n&inote_4=(120){1},\n`), stored: false },
    { name: "folder/bg.png", data: cover, stored: true },
    { name: "folder/track.mp3", data: TRACK_MP3, stored: true },
    { name: "folder/README.md", data: Buffer.from("submitter notes"), stored: false },
  ]);
}

async function seedLegacy(db: ReturnType<typeof openDatabase>, dir: string, payload: Buffer) {
  const event = db.query("SELECT id FROM events WHERE is_current = 1").get() as { id: number };
  const admin = db.query("SELECT id FROM users WHERE user_code = 'admin'").get() as { id: number };
  const originalRel = `events/${event.id}/submissions/legacy/source/original.zip`;
  const publicRel = `events/${event.id}/submissions/legacy/public/public.zip`;
  const previewKey = `events/${event.id}/preview/submission/legacy/maidata.txt`;
  mkdirSync(join(dir, originalRel, ".."), { recursive: true });
  mkdirSync(join(dir, publicRel, ".."), { recursive: true });
  mkdirSync(join(dir, previewKey, ".."), { recursive: true });
  writeFileSync(join(dir, originalRel), payload);
  writeFileSync(join(dir, publicRel), "public-package");
  writeFileSync(join(dir, previewKey), "preview-copy");
  const now = utcNowSqlite();
  db.query(
    `INSERT INTO submissions (
      event_id, user_id, source_song_id, source_kind, track, file_name, storage_path, public_storage_path,
      public_file_size, public_package_status, public_package_message, file_size, review_status, review_note, created_at, updated_at
    ) VALUES (?, ?, NULL, 'exhibition', 'exhibition', 'legacy-original.zip', ?, ?, 14, 'ready', '', ?, 'pending', '', ?, ?)`,
  ).run(event.id, admin.id, originalRel, publicRel, payload.length, now, now);
  const submission = db.query("SELECT id FROM submissions WHERE storage_path = ?").get(originalRel) as { id: number };
  db.query(
    `INSERT INTO preview_bundles (
      event_id, source_type, source_id, source_storage_path, status, maidata_key, error_code, error_message, video_status, video_error_message, created_at, updated_at
    ) VALUES (?, 'submission', ?, ?, 'ready', ?, '', '', 'none', '', ?, ?)`,
  ).run(event.id, submission.id, originalRel, previewKey, now, now);
  return { submissionId: submission.id, originalRel, publicRel, previewKey };
}

afterEach(() => {
  closeDb();
  resetSettingsCache();
  resetObjectStore();
});

describe("migrate extracted charts", () => {
  test("dry-run reports work and leaves legacy sources in place", async () => {
    const { db, dir } = await setup();
    const seeded = await seedLegacy(db, dir, await chartZip("Legacy"));
    const dry = await migrateExtractedCharts(db, { dryRun: true });
    expect(dry.migrated).toBe(1);
    const row = db.query("SELECT storage_path FROM submissions WHERE id = ?").get(seeded.submissionId) as { storage_path: string };
    expect(row.storage_path).toBe(seeded.originalRel);
    expect(await Bun.file(join(dir, seeded.originalRel)).exists()).toBe(true);
  });

  test("migrates a legacy archive, verifies members, then deletes sources", async () => {
    const { db, dir } = await setup();
    const seeded = await seedLegacy(db, dir, await chartZip("Legacy"));
    const result = await migrateExtractedCharts(db);
    expect(result.failed).toBe(0);
    expect(result.migrated).toBe(1);
    const row = db.query("SELECT storage_path, public_storage_path FROM submissions WHERE id = ?").get(seeded.submissionId) as {
      storage_path: string;
      public_storage_path: string | null;
    };
    expect(isExtractedStorage(row.storage_path)).toBe(true);
    expect(row.public_storage_path).toBeNull();
    const manifest = await verifyExtractedChart(row.storage_path);
    expect(manifest.members.some((member) => member.name === "folder/README.md")).toBe(true);
    expect(await Bun.file(join(dir, seeded.originalRel)).exists()).toBe(false);
    expect(await Bun.file(join(dir, seeded.publicRel)).exists()).toBe(false);
    expect(await Bun.file(join(dir, seeded.previewKey)).exists()).toBe(false);
    const again = await migrateExtractedCharts(db);
    expect(again.already_extracted).toBe(1);
    expect(again.failed).toBe(0);
  });

  test("keeps legacy sources when the archive cannot be extracted", async () => {
    const { db, dir } = await setup();
    const seeded = await seedLegacy(db, dir, Buffer.from("not-an-archive"));
    const result = await migrateExtractedCharts(db);
    expect(result.failed).toBe(1);
    const row = db.query("SELECT storage_path, public_storage_path FROM submissions WHERE id = ?").get(seeded.submissionId) as {
      storage_path: string;
      public_storage_path: string;
    };
    expect(row.storage_path).toBe(seeded.originalRel);
    expect(row.public_storage_path).toBe(seeded.publicRel);
    expect(await Bun.file(join(dir, seeded.originalRel)).text()).toBe("not-an-archive");
    expect(await Bun.file(join(dir, seeded.publicRel)).exists()).toBe(true);
    expect(await Bun.file(join(dir, seeded.previewKey)).exists()).toBe(true);
  });
});
