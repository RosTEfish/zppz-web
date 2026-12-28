import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import type { Database } from "bun:sqlite";
import { ApiError } from "../../core/errors.ts";
import { addSecondsSqlite, formatNaiveJson, utcNowSqlite } from "../../core/time.ts";
import { allRows, getDb, getRow, isConstraintError, transaction, type Row } from "../../db/client.ts";
import { serializeSubmission } from "../../http/helpers.ts";
import { enforceSongAllowed } from "../banlist/service.ts";
import { ArchiveParseError, VIDEO_MEMBER_NAMES, type PreparedArchive } from "../guessGame/importer.ts";
import { syncParsedSource, withCoverCleanup } from "../guessGame/sync.ts";
import { attachPreviewVideo, createProcessingBundle, publishPreviewCore } from "../preview/service.ts";
import { recordJobEvent, recordSources } from "../realtime/outbox.ts";
import {
  drainStorageDeletions,
  enqueueChartStorageDeletion,
  enqueueStorageDeletion,
  extractedObjectKeys,
  isExtractedStorage,
  prepareStoredChart,
  storePreparedChart,
} from "../storage/chartStorage.ts";
import { eligibleSong, requireNoOtherJTrack } from "./support.ts";

export { drainStorageDeletions };

const LEASE_SECONDS = 20 * 60;
const RETRY_DELAYS = [30, 120, 600];
const ACTIVE = ["queued", "processing"];
const VALIDATION_TIMEOUT_SECONDS = Number(process.env.SUBMISSION_VALIDATION_TIMEOUT_SECONDS || 300);

export class ActiveProcessingJobConflict extends Error {}
class ProcessingJobCancelled extends Error {}
class SubmissionIdTaken extends Error {}

const STAGE_MESSAGES: Record<string, string> = {
  uploaded: "压缩包已上传，等待后台校验",
  validating: "正在校验并解析谱面",
  accepted: "投稿已接收，正在准备预览素材",
  preview_core: "正在准备静态预览",
  public_package: "正在确认谱面下载文件",
  video: "正在准备视频背景",
  cleanup: "正在完成资源切换",
  complete: "后台资源处理完成",
};

const newId = () => crypto.randomUUID().replaceAll("-", "");
const loadJob = (db: Database, id: unknown) => getRow(db, "SELECT * FROM submission_processing_jobs WHERE id = ?", id);
const loadIntent = (db: Database, id: unknown) => (id ? getRow(db, "SELECT * FROM submission_upload_intents WHERE id = ?", id) : null);

function emitJob(db: Database, id: unknown): Row {
  const job = loadJob(db, id)!;
  recordJobEvent(db, { id: job.id, status: job.status, stage: job.stage, user_id: job.user_id });
  return job;
}

function sourceVersion(storagePath: string): string {
  return isExtractedStorage(storagePath) ? basename(dirname(storagePath)) : basename(storagePath, extname(storagePath));
}

function publicValidationMessage(error: ArchiveParseError | ApiError): string {
  const message = error instanceof ApiError ? String(error.detail) : error.message;
  if (message.includes("解析失败:")) return "压缩包解析失败，请检查文件格式和内容后重新上传";
  return message.slice(0, 500);
}

export function serializeProcessingJob(db: Database, job: Row, includePrivate = false) {
  const intent = loadIntent(db, job.upload_intent_id);
  const row = job.result_submission_id ? getRow(db, "SELECT * FROM submissions WHERE id = ?", job.result_submission_id) : null;
  const submission = row ? serializeSubmission(db, row, includePrivate) : null;
  let message = STAGE_MESSAGES[String(job.stage)] ?? "后台处理中";
  if (job.status === "failed") message = String(job.error_message || "后台处理失败");
  else if (job.status === "queued" && job.error_message) message = String(job.error_message);
  return {
    id: job.id,
    intent_id: job.upload_intent_id ?? null,
    status: job.status,
    stage: job.stage,
    message,
    file_name: intent ? intent.file_name : (submission?.file_name ?? "投稿资源"),
    file_size: Number(intent ? intent.file_size : (submission?.file_size ?? 0)),
    source_song_id: job.source_song_id ?? null,
    replace_submission_id: job.replace_submission_id ?? null,
    submission,
    created_at: formatNaiveJson(String(job.created_at)),
    updated_at: formatNaiveJson(String(job.updated_at)),
  };
}

export function jobForIntent(db: Database, intentId: unknown): Row | null {
  return getRow(db, "SELECT * FROM submission_processing_jobs WHERE upload_intent_id = ?", intentId);
}

export function enqueueUploadJob(db: Database, intent: Row): Row {
  const existing = jobForIntent(db, intent.id);
  if (existing) return existing;
  try {
    return transaction(db, () => {
      const now = utcNowSqlite();
      const [target, params] =
        intent.replace_submission_id != null
          ? ["replace_submission_id = ?", [intent.replace_submission_id]]
          : intent.source_song_id != null
            ? ["source_song_id = ?", [intent.source_song_id]]
            : ["source_song_id IS NULL AND replace_submission_id IS NULL", []];
      db.query(
        `UPDATE submission_processing_jobs SET superseded_at = ?, updated_at = ? WHERE event_id = ? AND user_id = ? AND status = 'failed' AND superseded_at IS NULL AND ${target}`,
      ).run(now, now, intent.event_id, intent.user_id, ...params);
      const id = newId();
      db.query(
        `INSERT INTO submission_processing_jobs (
          id, upload_intent_id, event_id, user_id, job_type, source_song_id, replace_submission_id, source_storage_path, source_version,
          status, stage, attempts, next_attempt_at, error_code, error_message, stage_timings_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'upload', ?, ?, ?, '', 'queued', 'uploaded', 0, ?, '', '', '{}', ?, ?)`,
      ).run(id, intent.id, intent.event_id, intent.user_id, intent.source_song_id, intent.replace_submission_id, intent.object_key, now, now, now);
      db.query("UPDATE submission_upload_intents SET status = 'uploaded', error_message = '', updated_at = ? WHERE id = ?").run(now, intent.id);
      return emitJob(db, id);
    });
  } catch (error) {
    if (!isConstraintError(error)) throw error;
    const exact = jobForIntent(db, intent.id);
    if (exact) return exact;
    throw new ActiveProcessingJobConflict();
  }
}

export function enqueueResourceRebuild(db: Database, row: Row, userId: number): Row {
  const active = () =>
    getRow(db, "SELECT * FROM submission_processing_jobs WHERE status IN ('queued','processing') AND (result_submission_id = ? OR replace_submission_id = ?)", row.id, row.id);
  const existing = active();
  if (existing) return existing;
  try {
    return transaction(db, () => {
      const now = utcNowSqlite();
      const id = newId();
      const storagePath = String(row.storage_path);
      db.query(
        `INSERT INTO submission_processing_jobs (
          id, upload_intent_id, event_id, user_id, job_type, source_song_id, replace_submission_id, result_submission_id, source_storage_path, source_version,
          status, stage, attempts, next_attempt_at, error_code, error_message, stage_timings_json, created_at, updated_at
        ) VALUES (?, NULL, ?, ?, 'resources_rebuild', ?, ?, ?, ?, ?, 'queued', 'accepted', 0, ?, '', '', '{}', ?, ?)`,
      ).run(id, row.event_id, userId, row.source_song_id, row.id, row.id, storagePath, sourceVersion(storagePath), now, now, now);
      db.query("UPDATE submissions SET public_package_status = 'processing', public_package_message = '', updated_at = ? WHERE id = ?").run(now, row.id);
      createProcessingBundle(db, { eventId: Number(row.event_id), sourceType: "submission", sourceId: Number(row.id), sourceStoragePath: storagePath, force: true });
      return emitJob(db, id);
    });
  } catch (error) {
    const raced = isConstraintError(error) ? active() : null;
    if (raced) return raced;
    throw error;
  }
}

export function listVisibleJobs(db: Database, eventId: number, userId: number | null = null): Row[] {
  const userFilter = userId == null ? "" : " AND user_id = ?";
  return allRows(
    db,
    `SELECT * FROM submission_processing_jobs WHERE event_id = ? AND superseded_at IS NULL AND status IN ('queued','processing','failed')${userFilter} ORDER BY created_at DESC`,
    ...(userId == null ? [eventId] : [eventId, userId]),
  );
}

export async function cancelProcessingJob(db: Database, jobId: unknown): Promise<Row> {
  const cancelled = transaction(db, () => {
    const job = loadJob(db, jobId);
    if (!job) throw new ApiError(404, "后台任务不存在");
    if (!ACTIVE.includes(String(job.status))) throw new ApiError(409, "该后台任务已经结束，无需取消");
    if (job.result_submission_id != null || !["uploaded", "validating"].includes(String(job.stage))) {
      throw new ApiError(409, "投稿已进入后续处理，无法取消，请等待完成或联系管理员");
    }
    const now = utcNowSqlite();
    const message = "已取消后台处理，可以重新上传";
    db.query(
      "UPDATE submission_processing_jobs SET status = 'cancelled', finished_at = ?, lease_until = NULL, next_attempt_at = NULL, error_code = 'cancelled_by_user', error_message = ?, superseded_at = ?, updated_at = ? WHERE id = ?",
    ).run(now, message, now, now, job.id);
    const intent = loadIntent(db, job.upload_intent_id);
    if (intent && ["pending", "uploaded", "processing"].includes(String(intent.status))) {
      db.query("UPDATE submission_upload_intents SET status = 'cancelled', error_message = ?, updated_at = ? WHERE id = ?").run(message, now, intent.id);
      enqueueStorageDeletion(db, String(intent.object_key));
    }
    return emitJob(db, job.id);
  });
  await drainStorageDeletions(db);
  return cancelled;
}

export function claimNextJob(db: Database): string | null {
  return transaction(db, () => {
    const now = utcNowSqlite();
    const candidate = getRow(
      db,
      `SELECT id FROM submission_processing_jobs WHERE superseded_at IS NULL AND (
        (status = 'queued' AND (next_attempt_at IS NULL OR next_attempt_at <= ?)) OR (status = 'processing' AND lease_until < ?)
      ) ORDER BY created_at ASC LIMIT 1`,
      now,
      now,
    );
    if (!candidate) return null;
    db.query(
      "UPDATE submission_processing_jobs SET status = 'processing', attempts = attempts + 1, lease_until = ?, error_code = '', error_message = '', updated_at = ? WHERE id = ?",
    ).run(addSecondsSqlite(LEASE_SECONDS), now, candidate.id);
    emitJob(db, candidate.id);
    return String(candidate.id);
  });
}

function requireProcessing(db: Database, jobId: string): Row {
  const job = loadJob(db, jobId);
  if (!job || job.status !== "processing") throw new ProcessingJobCancelled();
  return job;
}

function recordStage(db: Database, jobId: string, stage: string, metric?: { name: string; started: number; bytes: number }): Row {
  return transaction(db, () => {
    const job = requireProcessing(db, jobId);
    let timings = String(job.stage_timings_json || "{}");
    if (metric) {
      let values: Record<string, number> = {};
      try {
        const parsed = JSON.parse(timings);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) values = parsed;
      } catch {
        // Start a fresh timing record.
      }
      values[`${metric.name}_seconds`] = Math.round(performance.now() - metric.started) / 1000;
      values[`${metric.name}_bytes`] = metric.bytes;
      timings = JSON.stringify(values);
    }
    db.query("UPDATE submission_processing_jobs SET stage = ?, lease_until = ?, stage_timings_json = ?, updated_at = ? WHERE id = ?").run(
      stage,
      addSecondsSqlite(LEASE_SECONDS),
      timings,
      utcNowSqlite(),
      jobId,
    );
    return job.stage === stage ? loadJob(db, jobId)! : emitJob(db, jobId);
  });
}

function promotionContext(db: Database, intent: Row) {
  const eventId = Number(intent.event_id);
  const userId = Number(intent.user_id);
  const isAdmin = Boolean(intent.is_admin);
  const row = intent.replace_submission_id != null ? getRow(db, "SELECT * FROM submissions WHERE id = ?", intent.replace_submission_id) : null;
  if (intent.replace_submission_id != null && (!row || Number(row.event_id) !== eventId || (!isAdmin && Number(row.user_id) !== userId))) {
    throw new ApiError(404, "待替换投稿不存在");
  }
  let song: Row | null = null;
  let sourceKind = "exhibition";
  if (row && row.source_song_id != null) {
    song = getRow(db, "SELECT * FROM songs WHERE id = ?", row.source_song_id);
    sourceKind = String(row.source_kind);
  } else if (intent.source_song_id != null) {
    if (isAdmin) {
      song = getRow(db, "SELECT * FROM songs WHERE id = ?", intent.source_song_id);
      sourceKind = row ? String(row.source_kind) : "self";
    } else {
      ({ song, sourceKind } = eligibleSong(db, eventId, userId, Number(intent.source_song_id)));
    }
  }
  if (song) enforceSongAllowed(db, String(song.song_name), String(song.artist), Boolean(intent.acknowledge_ban_warning));
  if (intent.track === "j") requireNoOtherJTrack(db, eventId, row ? Number(row.user_id) : userId, row ? Number(row.id) : null);
  if (row && !isAdmin && row.source_song_id == null && intent.track !== "exhibition") throw new ApiError(422, "独立场外投稿不能改为普通或 J 投稿");
  if (!row && song && getRow(db, "SELECT id FROM submissions WHERE event_id = ? AND user_id = ? AND source_song_id = ?", eventId, userId, song.id)) {
    throw new ApiError(409, "该候选已有投稿，请使用替换功能");
  }
  return { eventId, userId, row, song, sourceKind };
}

/**
 * Store the extracted chart and switch the submission to it. Files are uploaded before the
 * database transaction so no write lock is held during storage I/O.
 */
export async function promoteSubmission(db: Database, intent: Row, prepared: PreparedArchive, jobId: string | null = null): Promise<Row> {
  for (let attempt = 0; ; attempt += 1) {
    const initial = promotionContext(db, intent);
    const submissionId = initial.row ? Number(initial.row.id) : Number(getRow(db, "SELECT COALESCE(MAX(id), 0) + 1 AS id FROM submissions")!.id);
    const oldSource = initial.row ? String(initial.row.storage_path) : null;
    const oldPublic = initial.row?.public_storage_path ? String(initial.row.public_storage_path) : null;
    const oldKeys = oldSource ? await extractedObjectKeys(oldSource) : [];
    const finalSource = await storePreparedChart({
      eventId: initial.eventId,
      sourceKind: "submission",
      sourceId: submissionId,
      originalFileName: String(intent.file_name),
      prepared,
    });
    try {
      return withCoverCleanup(db, (track) => {
        if (jobId) requireProcessing(db, jobId);
        const { eventId, userId, row, song, sourceKind } = promotionContext(db, intent);
        if (!row && getRow(db, "SELECT id FROM submissions WHERE id = ?", submissionId)) throw new SubmissionIdTaken();
        if (row && row.storage_path !== oldSource) throw new SubmissionIdTaken();
        const now = utcNowSqlite();
        const parsed = prepared.parsed;
        const packageStatus = jobId ? "processing" : "ready";
        if (!row) {
          db.query(
            `INSERT INTO submissions (id, event_id, user_id, source_song_id, source_kind, track, file_name, storage_path, public_package_status, public_package_message, track_duration_seconds, has_readme, file_size, review_status, review_note, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, 'approved', '', ?, ?)`,
          ).run(submissionId, eventId, userId, song?.id ?? null, sourceKind, intent.track, intent.file_name, finalSource, packageStatus, parsed.trackDurationSeconds, parsed.hasReadme ? 1 : 0, intent.file_size, now, now);
        } else {
          db.query(
            `UPDATE submissions SET track = ?, file_name = ?, storage_path = ?, file_size = ?, track_duration_seconds = ?, has_readme = ?, source_kind = ?,
             public_storage_path = NULL, public_file_size = NULL, public_package_status = ?, public_package_message = '', updated_at = ? WHERE id = ?`,
          ).run(intent.track, intent.file_name, finalSource, intent.file_size, parsed.trackDurationSeconds, parsed.hasReadme ? 1 : 0, sourceKind, packageStatus, now, submissionId);
        }
        track(
          syncParsedSource(db, {
            eventId,
            sourceType: String(intent.track),
            sourceId: submissionId,
            fileName: String(intent.file_name),
            storagePath: finalSource,
            parsed,
            isSelfSelected: sourceKind === "self",
            matchSourceType: row ? String(row.track) : null,
          }),
        );
        recordSources(db, "guess.state", ["GuessChart"]);
        if (jobId) {
          createProcessingBundle(db, { eventId, sourceType: "submission", sourceId: submissionId, sourceStoragePath: finalSource, force: true });
          db.query("UPDATE submission_upload_intents SET result_submission_id = ?, updated_at = ? WHERE id = ?").run(submissionId, now, intent.id);
          db.query(
            "UPDATE submission_processing_jobs SET result_submission_id = ?, source_storage_path = ?, source_version = ?, accepted_at = ?, stage = 'accepted', updated_at = ? WHERE id = ?",
          ).run(submissionId, finalSource, sourceVersion(finalSource), now, now, jobId);
          emitJob(db, jobId);
        } else {
          db.query("UPDATE submission_upload_intents SET status = 'completed', result_submission_id = ?, error_message = '', updated_at = ? WHERE id = ?").run(submissionId, now, intent.id);
          enqueueStorageDeletion(db, String(intent.object_key));
        }
        for (const key of oldKeys) enqueueStorageDeletion(db, key);
        enqueueStorageDeletion(db, oldPublic);
        return getRow(db, "SELECT * FROM submissions WHERE id = ?", submissionId)!;
      });
    } catch (error) {
      await enqueueChartStorageDeletion(db, finalSource).catch((cleanupError) => console.error("Failed to queue cleanup of uncommitted chart", cleanupError));
      if (error instanceof SubmissionIdTaken && attempt < 3) continue;
      throw error;
    }
  }
}

async function prepareWithTimeout(sourcePath: string, fileName: string, destination: string): Promise<PreparedArchive> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ArchiveParseError(`谱面校验超时（超过 ${VALIDATION_TIMEOUT_SECONDS} 秒），请检查压缩包后重新上传`)), VALIDATION_TIMEOUT_SECONDS * 1000);
  });
  try {
    return await Promise.race([prepareStoredChart(sourcePath, destination, fileName), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const totalBytes = (paths: string[]) => paths.reduce((total, path) => total + statSync(path).size, 0);

async function failJob(db: Database, jobId: string, errorCode: string, errorMessage: string): Promise<void> {
  const failed = transaction(db, () => {
    const job = loadJob(db, jobId);
    if (!job || job.status !== "processing") return false;
    const now = utcNowSqlite();
    db.query(
      "UPDATE submission_processing_jobs SET status = 'failed', error_code = ?, error_message = ?, finished_at = ?, lease_until = NULL, next_attempt_at = NULL, updated_at = ? WHERE id = ?",
    ).run(errorCode, errorMessage, now, now, jobId);
    const intent = loadIntent(db, job.upload_intent_id);
    if (intent) {
      db.query("UPDATE submission_upload_intents SET status = 'failed', error_message = ?, updated_at = ? WHERE id = ?").run(errorMessage, now, intent.id);
      enqueueStorageDeletion(db, String(intent.object_key));
    }
    emitJob(db, jobId);
    return true;
  });
  if (failed) await drainStorageDeletions(db);
}

function publishPublicPackage(db: Database, submissionId: number, expectedSource: string): void {
  try {
    transaction(db, () => {
      const current = getRow(db, "SELECT * FROM submissions WHERE id = ?", submissionId);
      if (!current || current.storage_path !== expectedSource) return;
      db.query("UPDATE submissions SET public_storage_path = NULL, public_file_size = NULL, public_package_status = 'ready', public_package_message = '', updated_at = ? WHERE id = ?").run(
        utcNowSqlite(),
        submissionId,
      );
      if (current.public_storage_path) enqueueStorageDeletion(db, String(current.public_storage_path));
    });
  } catch (error) {
    console.error(`Public download readiness failed for submission=${submissionId}`, error);
    db.query("UPDATE submissions SET public_package_status = 'failed', public_package_message = '谱面下载文件确认失败，请联系管理员重试', updated_at = ? WHERE id = ? AND storage_path = ?").run(
      utcNowSqlite(),
      submissionId,
      expectedSource,
    );
  }
}

export async function processJob(jobId: string): Promise<void> {
  const db = getDb();
  let job = loadJob(db, jobId);
  if (!job || job.status !== "processing") return;
  const directory = mkdtempSync(join(tmpdir(), "zppz-submission-job-"));
  try {
    const intent = loadIntent(db, job.upload_intent_id);
    let row = job.result_submission_id != null ? getRow(db, "SELECT * FROM submissions WHERE id = ?", job.result_submission_id) : null;
    if (!getRow(db, "SELECT id FROM users WHERE id = ?", job.user_id) || !getRow(db, "SELECT id FROM events WHERE id = ?", job.event_id)) {
      throw new ArchiveParseError("投稿所属用户或赛事不存在");
    }
    if (job.job_type === "upload" && !intent) throw new ArchiveParseError("上传记录不存在");
    if (job.job_type === "resources_rebuild" && !row) throw new ArchiveParseError("待重建投稿不存在");

    recordStage(db, jobId, "validating");
    let started = performance.now();
    const sourcePath = String(job.source_storage_path);
    const prepared = await prepareWithTimeout(sourcePath, String(intent?.file_name ?? row?.file_name ?? sourcePath), join(directory, "assets"));
    recordStage(db, jobId, "validating", { name: "download_extract_parse", started, bytes: totalBytes(Object.values(prepared.members)) });

    if (!row) {
      started = performance.now();
      row = await promoteSubmission(db, intent!, prepared, jobId);
      job = recordStage(db, jobId, "accepted", { name: "accepted", started, bytes: Number(intent!.file_size) });
    } else if (row.storage_path !== job.source_storage_path) {
      throw new ArchiveParseError("投稿版本已经变更，旧任务已停止");
    }

    const submissionId = Number(row.id);
    const source = { eventId: Number(row.event_id), sourceType: "submission", sourceId: submissionId, sourceStoragePath: String(job.source_storage_path) };

    recordStage(db, jobId, "preview_core");
    started = performance.now();
    createProcessingBundle(db, { ...source, force: true });
    await publishPreviewCore(db, source, prepared.files);
    const coreBytes = totalBytes(Object.entries(prepared.files).filter(([name]) => name === "maidata.txt" || name.startsWith("track.") || name.startsWith("bg.")).map(([, path]) => path));
    recordStage(db, jobId, "preview_core", { name: "preview_core", started, bytes: coreBytes });

    recordStage(db, jobId, "public_package");
    started = performance.now();
    publishPublicPackage(db, submissionId, source.sourceStoragePath);
    recordStage(db, jobId, "public_package", { name: "public_package", started, bytes: totalBytes(Object.values(prepared.members)) });

    recordStage(db, jobId, "video");
    started = performance.now();
    const video = VIDEO_MEMBER_NAMES.find((name) => prepared.files[name]);
    if (video) await attachPreviewVideo(db, source, prepared.files);
    recordStage(db, jobId, "video", { name: "video", started, bytes: video ? statSync(prepared.files[video]!).size : 0 });

    recordStage(db, jobId, "cleanup");
    if (intent) {
      transaction(db, () => {
        enqueueStorageDeletion(db, String(intent.object_key));
        db.query("UPDATE submission_upload_intents SET status = 'completed', error_message = '', updated_at = ? WHERE id = ?").run(utcNowSqlite(), intent.id);
      });
    }
    await drainStorageDeletions(db);
    transaction(db, () => {
      requireProcessing(db, jobId);
      const now = utcNowSqlite();
      db.query(
        "UPDATE submission_processing_jobs SET status = 'completed', stage = 'complete', finished_at = ?, lease_until = NULL, next_attempt_at = NULL, error_code = '', error_message = '', updated_at = ? WHERE id = ?",
      ).run(now, now, jobId);
      emitJob(db, jobId);
    });
  } catch (error) {
    if (error instanceof ProcessingJobCancelled) return;
    if (error instanceof ArchiveParseError || error instanceof ApiError) {
      await failJob(db, jobId, "archive_invalid", publicValidationMessage(error));
      return;
    }
    console.error(`Submission processing job failed: ${jobId}`, error);
    const current = loadJob(db, jobId);
    if (!current || current.status !== "processing") return;
    const attempts = Number(current.attempts);
    if (attempts > RETRY_DELAYS.length) {
      await failJob(db, jobId, "processing_failed", "后台处理失败，请重新上传或联系管理员");
      return;
    }
    transaction(db, () => {
      db.query(
        "UPDATE submission_processing_jobs SET status = 'queued', next_attempt_at = ?, error_code = 'temporary_processing_error', error_message = '后台处理暂时失败，系统将自动重试', lease_until = NULL, updated_at = ? WHERE id = ?",
      ).run(addSecondsSqlite(RETRY_DELAYS[Math.max(attempts - 1, 0)]!), utcNowSqlite(), jobId);
      emitJob(db, jobId);
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export async function processNextJob(): Promise<boolean> {
  const jobId = claimNextJob(getDb());
  if (!jobId) return false;
  await processJob(jobId);
  return true;
}

export async function cleanupExpiredUploadIntents(): Promise<number> {
  const db = getDb();
  const count = transaction(db, () => {
    const now = utcNowSqlite();
    const rows = allRows(db, "SELECT id, object_key FROM submission_upload_intents WHERE status = 'pending' AND expires_at < ? ORDER BY expires_at LIMIT 100", now);
    for (const intent of rows) {
      db.query("UPDATE submission_upload_intents SET status = 'expired', error_message = '上传意图已过期', updated_at = ? WHERE id = ?").run(now, intent.id);
      enqueueStorageDeletion(db, String(intent.object_key));
    }
    return rows.length;
  });
  await drainStorageDeletions(db);
  return count;
}
