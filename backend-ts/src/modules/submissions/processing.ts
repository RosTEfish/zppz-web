import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { getSettings } from "../../core/config.ts";
import { utcNowSqlite } from "../../core/time.ts";
import { getDb } from "../../db/client.ts";
import { enforceSongAllowed } from "../banlist/service.ts";
import { ArchiveParseError, buildPublicPackage, prepareArchive, type ParsedArchive } from "../guessGame/importer.ts";
import { enqueueChartStorageDeletion, enqueueStorageDeletion, isExtractedStorage, loadManifest, materializedMembers, storePreparedChart } from "../storage/chartStorage.ts";
import { getObjectStore, materializedObject } from "../storage/objectStorage.ts";
import { buildZip } from "../storage/downloads.ts";
import { recordJobEvent, recordSources } from "../realtime/outbox.ts";
import { ensurePreviewBundle } from "../preview/service.ts";

const LEASE_SECONDS = 20 * 60;

export function serializeProcessingJob(db: Database, job: Record<string, unknown>, includePrivate = false) {
  const submission = job.result_submission_id
    ? (db.query("SELECT * FROM submissions WHERE id = ?").get(job.result_submission_id as number) as Record<string, unknown> | null)
    : null;
  return {
    id: job.id,
    job_type: job.job_type,
    status: job.status,
    stage: job.stage,
    error_code: job.error_code,
    error_message: job.error_message,
    source_song_id: job.source_song_id,
    replace_submission_id: job.replace_submission_id,
    result_submission_id: job.result_submission_id,
    submission: submission
      ? {
          id: submission.id,
          file_name: submission.file_name,
          review_status: submission.review_status,
        }
      : null,
    created_at: job.created_at,
    updated_at: job.updated_at,
    ...(includePrivate ? { user_id: job.user_id } : {}),
  };
}

export function enqueueUploadJob(db: Database, intent: Record<string, unknown>, options: { emit?: boolean } = {}) {
  const existing = db.query("SELECT * FROM submission_processing_jobs WHERE upload_intent_id = ?").get(intent.id as string) as Record<string, unknown> | null;
  if (existing) return existing;
  const now = utcNowSqlite();
  const id = crypto.randomUUID().replaceAll("-", "");
  db.query(
    `INSERT INTO submission_processing_jobs (
      id, upload_intent_id, event_id, user_id, job_type, source_song_id, replace_submission_id, source_storage_path, source_version,
      status, stage, attempts, next_attempt_at, error_code, error_message, stage_timings_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 'upload', ?, ?, ?, '', 'queued', 'uploaded', 0, ?, '', '', '{}', ?, ?)`,
  ).run(id, intent.id, intent.event_id, intent.user_id, intent.source_song_id, intent.replace_submission_id, intent.object_key, now, now, now);
  db.query("UPDATE submission_upload_intents SET status = 'uploaded', error_message = '', updated_at = ? WHERE id = ?").run(now, intent.id);
  const job = db.query("SELECT * FROM submission_processing_jobs WHERE id = ?").get(id) as Record<string, unknown>;
  if (options.emit !== false) recordJobEvent(db, job as { id: unknown; status: unknown; stage: unknown; user_id: unknown });
  return job;
}

function writeCover(eventId: number, sourceType: string, sourceId: number, parsed: ParsedArchive): string {
  if (!parsed.coverBytes) return "";
  const name = `${crypto.randomUUID().replaceAll("-", "")}${parsed.coverSuffix || ".jpg"}`;
  const dir = join(getSettings().assetsDir, "guess-covers");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), parsed.coverBytes);
  return `/api/v1/assets/guess-covers/${name}`;
}

export function syncParsedSource(db: Database, eventId: number, sourceType: string, sourceId: number, storagePath: string, parsed: ParsedArchive) {
  const coverPath = writeCover(eventId, sourceType, sourceId, parsed);
  const existing = db
    .query("SELECT * FROM guess_charts WHERE event_id = ? AND source_submission_type = ? AND source_submission_id = ?")
    .all(eventId, sourceType, sourceId) as Array<Record<string, unknown>>;
  const bySlot = new Map(existing.map((row) => [String(row.source_level_slot), row]));
  const now = utcNowSqlite();
  const group = `${parsed.title.trim().toLowerCase()}||${parsed.author.trim().toLowerCase()}`;
  const lane = ["normal", "j", "exhibition"].includes(sourceType) ? sourceType : "normal";
  const active = new Set<string>();
  for (const level of parsed.levels) {
    active.add(level.slot);
    const chart = bySlot.get(level.slot);
    if (!chart) {
      db.query(
        `INSERT INTO guess_charts (event_id, title, author, designer, level, lane, guess_group_key, source_submission_type, source_submission_id, source_level_slot, cover_path, storage_path, is_self_selected, plays, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`,
      ).run(eventId, parsed.title, parsed.author, level.designer, level.level, lane, group, sourceType, sourceId, level.slot, coverPath, storagePath, now, now);
    } else {
      db.query(
        "UPDATE guess_charts SET title=?, author=?, designer=?, level=?, lane=?, guess_group_key=?, cover_path=?, storage_path=?, updated_at=? WHERE id=?",
      ).run(parsed.title, parsed.author, level.designer, level.level, lane, group, coverPath, storagePath, now, chart.id);
    }
  }
  for (const chart of existing) {
    if (!active.has(String(chart.source_level_slot))) db.query("DELETE FROM guess_charts WHERE id = ?").run(chart.id);
  }
  recordSources(db, "guess.state", ["GuessChart"]);
}

export async function processJob(jobId: string, options: { emit?: boolean } = {}): Promise<void> {
  const db = getDb();
  const job = db.query("SELECT * FROM submission_processing_jobs WHERE id = ?").get(jobId) as Record<string, unknown> | null;
  if (!job || job.status !== "processing") return;
  const intent = job.upload_intent_id
    ? (db.query("SELECT * FROM submission_upload_intents WHERE id = ?").get(job.upload_intent_id as string) as Record<string, unknown> | null)
    : null;
  try {
    if (job.job_type === "resources_rebuild") {
      const row = db.query("SELECT * FROM submissions WHERE id = ?").get(job.result_submission_id as number) as Record<string, unknown>;
      await ensurePreviewBundle(db, {
        eventId: Number(row.event_id),
        sourceType: "submission",
        sourceId: Number(row.id),
        sourceStoragePath: String(row.storage_path),
        force: true,
      });
    } else {
      if (!intent) throw new ArchiveParseError("上传记录不存在");
      const suffix = String(intent.file_name).includes(".") ? String(intent.file_name).slice(String(intent.file_name).lastIndexOf(".")) : "";
      const object = await materializedObject(String(intent.object_key), suffix);
      const dir = mkdtempSync(join(tmpdir(), "zppz-job-"));
      try {
        const prepared = await prepareArchive(object.path, dir);
        const song = intent.source_song_id
          ? (db.query("SELECT * FROM songs WHERE id = ?").get(intent.source_song_id as number) as Record<string, unknown> | null)
          : null;
        if (song) enforceSongAllowed(db, String(song.song_name), String(song.artist), Boolean(intent.acknowledge_ban_warning));
        let row = intent.replace_submission_id
          ? (db.query("SELECT * FROM submissions WHERE id = ?").get(intent.replace_submission_id as number) as Record<string, unknown> | null)
          : null;
        const now = utcNowSqlite();
        if (!row) {
          db.query(
            `INSERT INTO submissions (event_id, user_id, source_song_id, source_kind, track, file_name, storage_path, public_package_status, public_package_message, track_duration_seconds, has_readme, file_size, review_status, review_note, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', '', ?, ?, ?, 'approved', '', ?, ?)`,
          ).run(
            intent.event_id,
            intent.user_id,
            intent.source_song_id,
            song && Number(song.submitted_by_id) === Number(intent.user_id) ? "self" : intent.source_song_id ? "assigned" : "exhibition",
            intent.track,
            intent.file_name,
            intent.object_key,
            prepared.parsed.trackDurationSeconds,
            prepared.parsed.hasReadme ? 1 : 0,
            intent.file_size,
            now,
            now,
          );
          row = db.query("SELECT * FROM submissions WHERE user_id = ? ORDER BY id DESC LIMIT 1").get(intent.user_id as number) as Record<string, unknown>;
        }
        const storagePath = await storePreparedChart({
          eventId: Number(intent.event_id),
          sourceKind: "submission",
          sourceId: Number(row.id),
          originalFileName: String(intent.file_name),
          prepared,
        });
        const publicPath = join(getSettings().uploadsDir, "events", String(intent.event_id), "public", `submission-${row.id}-${crypto.randomUUID().slice(0, 12)}.zip`);
        await buildPublicPackage(publicPath, prepared.files);
        const publicKey = publicPath.slice(getSettings().dataDir.length + 1).replaceAll("\\", "/");
        if (getObjectStore().backend === "r2") await getObjectStore().putFile(publicKey, publicPath, "application/zip");
        db.query(
          `UPDATE submissions SET track=?, file_name=?, storage_path=?, public_storage_path=?, public_package_status='ready', public_package_message='', file_size=?, track_duration_seconds=?, has_readme=?, updated_at=? WHERE id=?`,
        ).run(intent.track, intent.file_name, storagePath, publicKey, intent.file_size, prepared.parsed.trackDurationSeconds, prepared.parsed.hasReadme ? 1 : 0, now, row.id);
        db.query("UPDATE submission_upload_intents SET status='completed', result_submission_id=?, updated_at=? WHERE id=?").run(row.id, now, intent.id);
        syncParsedSource(db, Number(intent.event_id), String(intent.track), Number(row.id), storagePath, prepared.parsed);
        if (getSettings().previewEnabled) {
          await ensurePreviewBundle(db, {
            eventId: Number(intent.event_id),
            sourceType: "submission",
            sourceId: Number(row.id),
            sourceStoragePath: storagePath,
          });
        }
        enqueueStorageDeletion(db, String(intent.object_key));
        db.query(
          "UPDATE submission_processing_jobs SET status='completed', stage='complete', result_submission_id=?, finished_at=?, lease_until=NULL, updated_at=? WHERE id=?",
        ).run(row.id, now, now, jobId);
      } finally {
        object.cleanup();
        rmSync(dir, { recursive: true, force: true });
      }
    }
    if (options.emit !== false) {
      const finished = db.query("SELECT * FROM submission_processing_jobs WHERE id = ?").get(jobId) as Record<string, unknown>;
      recordJobEvent(db, finished as { id: unknown; status: unknown; stage: unknown; user_id: unknown });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const now = utcNowSqlite();
    db.query("UPDATE submission_processing_jobs SET status='failed', error_code='processing_failed', error_message=?, finished_at=?, lease_until=NULL, updated_at=? WHERE id=?").run(
      message.slice(0, 500),
      now,
      now,
      jobId,
    );
    if (intent) db.query("UPDATE submission_upload_intents SET status='failed', error_message=?, updated_at=? WHERE id=?").run(message.slice(0, 500), now, intent.id);
    if (options.emit !== false) {
      const failed = db.query("SELECT * FROM submission_processing_jobs WHERE id = ?").get(jobId) as Record<string, unknown>;
      recordJobEvent(db, failed as { id: unknown; status: unknown; stage: unknown; user_id: unknown });
    }
  }
}

export async function processNextJob(): Promise<boolean> {
  const db = getDb();
  const now = utcNowSqlite();
  const candidate = db
    .query(
      "SELECT id FROM submission_processing_jobs WHERE status = 'queued' OR (status = 'processing' AND lease_until < ?) ORDER BY created_at ASC LIMIT 1",
    )
    .get(now) as { id: string } | null;
  if (!candidate) return false;
  const lease = new Date(Date.now() + LEASE_SECONDS * 1000).toISOString().replace("T", " ").replace("Z", "");
  db.query("UPDATE submission_processing_jobs SET status='processing', attempts=attempts+1, lease_until=?, error_code='', error_message='', updated_at=? WHERE id=?").run(
    lease,
    now,
    candidate.id,
  );
  const claimed = db.query("SELECT * FROM submission_processing_jobs WHERE id = ?").get(candidate.id) as Record<string, unknown>;
  recordJobEvent(db, claimed as { id: unknown; status: unknown; stage: unknown; user_id: unknown });
  await processJob(candidate.id);
  return true;
}

export async function cleanupExpiredUploadIntents(): Promise<number> {
  const db = getDb();
  const rows = db.query("SELECT * FROM submission_upload_intents WHERE status = 'pending' AND expires_at < ? LIMIT 100").all(utcNowSqlite()) as Array<
    Record<string, unknown>
  >;
  for (const intent of rows) {
    db.query("UPDATE submission_upload_intents SET status='expired', error_message='上传意图已过期', updated_at=? WHERE id=?").run(utcNowSqlite(), intent.id);
    enqueueStorageDeletion(db, String(intent.object_key));
  }
  await drainStorageDeletions();
  return rows.length;
}

export async function drainStorageDeletions(): Promise<void> {
  const db = getDb();
  const rows = db.query("SELECT * FROM storage_deletions ORDER BY id LIMIT 100").all() as Array<Record<string, unknown>>;
  for (const row of rows) {
    try {
      await getObjectStore().delete(String(row.object_key));
      db.query("DELETE FROM storage_deletions WHERE id = ?").run(row.id);
    } catch (error) {
      db.query("UPDATE storage_deletions SET attempts = attempts + 1, last_error = ?, updated_at = ? WHERE id = ?").run(
        String(error instanceof Error ? error.message : error).slice(0, 500),
        utcNowSqlite(),
        row.id,
      );
    }
  }
}

async function parseStoredSource(storagePath: string, fileName: string) {
  const dir = mkdtempSync(join(tmpdir(), "zppz-rebuild-"));
  try {
    if (isExtractedStorage(storagePath)) {
      const manifest = await loadManifest(storagePath);
      const materialized = await materializedMembers(manifest);
      try {
        const zipPath = join(dir, "chart.zip");
        writeFileSync(
          zipPath,
          await buildZip(Object.entries(materialized.files).map(([name, path]) => ({ name, data: readFileSync(path), stored: true }))),
        );
        return await prepareArchive(zipPath, join(dir, "out"));
      } finally {
        materialized.cleanup();
      }
    }
    const suffix = fileName.includes(".") ? fileName.slice(fileName.lastIndexOf(".")) : "";
    const object = await materializedObject(storagePath, suffix);
    try {
      return await prepareArchive(object.path, join(dir, "out"));
    } finally {
      object.cleanup();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function rebuildEventCharts(db: Database, eventId: number) {
  const submissions = db.query("SELECT * FROM submissions WHERE event_id = ? ORDER BY id ASC").all(eventId) as Array<Record<string, unknown>>;
  const archives = db.query("SELECT * FROM admin_guess_archives WHERE event_id = ? ORDER BY id ASC").all(eventId) as Array<Record<string, unknown>>;
  const sources: Array<{ sourceType: string; row: Record<string, unknown> }> = [
    ...submissions.map((row) => ({ sourceType: ["normal", "j", "exhibition"].includes(String(row.track)) ? String(row.track) : "normal", row })),
    ...archives.map((row) => ({ sourceType: "admin", row })),
  ];
  const result = { message: "投稿解析完成", scanned: sources.length, created: 0, updated: 0, deleted: 0, issues: 0 };
  const active = new Set(sources.map((item) => `${item.sourceType}:${item.row.id}`));
  for (const source of sources) {
    const before = db
      .query("SELECT id FROM guess_charts WHERE event_id = ? AND source_submission_type = ? AND source_submission_id = ?")
      .all(eventId, source.sourceType, source.row.id) as Array<{ id: number }>;
    try {
      const prepared = await parseStoredSource(String(source.row.storage_path), String(source.row.file_name ?? "chart.zip"));
      if (source.sourceType !== "admin") {
        db.query("UPDATE submissions SET track_duration_seconds = ?, public_package_status = 'ready', public_package_message = '', updated_at = ? WHERE id = ?").run(
          prepared.parsed.trackDurationSeconds,
          utcNowSqlite(),
          source.row.id,
        );
      }
      syncParsedSource(db, eventId, source.sourceType, Number(source.row.id), String(source.row.storage_path), prepared.parsed);
      const after = db
        .query("SELECT id FROM guess_charts WHERE event_id = ? AND source_submission_type = ? AND source_submission_id = ?")
        .all(eventId, source.sourceType, source.row.id) as Array<{ id: number }>;
      if (!before.length) result.created += after.length;
      else result.updated += after.length;
      db.query("DELETE FROM import_issues WHERE event_id = ? AND source_type = ? AND source_id = ?").run(eventId, source.sourceType, source.row.id);
    } catch (error) {
      result.issues += 1;
      const now = utcNowSqlite();
      db.query("DELETE FROM import_issues WHERE event_id = ? AND source_type = ? AND source_id = ?").run(eventId, source.sourceType, source.row.id);
      db.query(
        "INSERT INTO import_issues (event_id, source_type, source_id, file_name, issue_type, message, created_at, updated_at) VALUES (?, ?, ?, ?, 'parse', ?, ?, ?)",
      ).run(eventId, source.sourceType, source.row.id, String(source.row.file_name ?? ""), String(error instanceof Error ? error.message : error).slice(0, 500), now, now);
    }
  }
  const sourced = db
    .query("SELECT * FROM guess_charts WHERE event_id = ? AND source_submission_id IS NOT NULL AND source_submission_type IN ('normal','j','exhibition','admin')")
    .all(eventId) as Array<Record<string, unknown>>;
  for (const chart of sourced) {
    if (!active.has(`${chart.source_submission_type}:${chart.source_submission_id}`)) {
      db.query("DELETE FROM guess_charts WHERE id = ?").run(chart.id);
      result.deleted += 1;
    }
  }
  recordSources(db, "guess.state", ["GuessChart"]);
  return result;
}

void enqueueChartStorageDeletion;
