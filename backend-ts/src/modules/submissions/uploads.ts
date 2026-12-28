import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, join, posix } from "node:path";
import type { Database } from "bun:sqlite";
import { getSettings } from "../../core/config.ts";
import { ApiError } from "../../core/errors.ts";
import type { UserRow } from "../../core/roles.ts";
import { addSecondsSqlite, formatNaiveJson, isExpired, utcNowSqlite } from "../../core/time.ts";
import { getRow, transaction, type Row } from "../../db/client.ts";
import { currentEventId } from "../../http/helpers.ts";
import { enforceSongAllowed } from "../banlist/service.ts";
import { ArchiveParseError, prepareArchive } from "../guessGame/importer.ts";
import { ensurePreviewBundle } from "../preview/service.ts";
import { deleteObjectOrQueue, drainStorageDeletionsInBackground } from "../storage/chartStorage.ts";
import { getObjectStore, materializedObject } from "../storage/objectStorage.ts";
import { ActiveProcessingJobConflict, enqueueUploadJob, jobForIntent, promoteSubmission, serializeProcessingJob } from "./processing.ts";
import { canManageSubmissions, eligibleSong, normalizeTrack, requireParticipant, requireSubmissionPhase } from "./support.ts";

const ARCHIVE_CONTENT_TYPES: Record<string, string> = {
  ".zip": "application/zip",
  ".7z": "application/x-7z-compressed",
  ".rar": "application/vnd.rar",
};

export type UploadIntentInput = {
  file_name: string;
  file_size: number;
  content_type: string;
  track?: string | null;
  song_id?: number | null;
  submission_id?: number | null;
  acknowledge_ban_warning?: boolean;
};

const maxUploadBytes = () => getSettings().maxUploadMb * 1024 * 1024;
const loadIntent = (db: Database, id: unknown) => getRow(db, "SELECT * FROM submission_upload_intents WHERE id = ?", id);

export function archiveContentType(fileName: string): string {
  const suffix = extname(fileName).toLowerCase();
  const contentType = ARCHIVE_CONTENT_TYPES[suffix];
  if (!contentType) throw new ApiError(400, `不支持的文件类型：${suffix || "无扩展名"}`);
  return contentType;
}

export function validateUploadMetadata(fileName: string, size: number, contentType: string): string {
  const expected = archiveContentType(fileName);
  if (size <= 0) throw new ApiError(422, "文件不能为空");
  if (size > maxUploadBytes()) throw new ApiError(413, `文件不能超过 ${getSettings().maxUploadMb} MB`);
  if (contentType !== expected) throw new ApiError(422, `文件 Content-Type 必须为 ${expected}`);
  return extname(fileName).toLowerCase();
}

export function formFlag(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  return ["1", "true", "yes", "on"].includes(String(value ?? "").trim().toLowerCase());
}

function createUploadIntent(
  db: Database,
  options: {
    eventId: number;
    userId: number;
    songId: number | null;
    submissionId: number | null;
    track: string;
    fileName: string;
    fileSize: number;
    contentType: string;
    acknowledgeBanWarning: boolean;
    isAdmin: boolean;
  },
): Row {
  const fileName = posix.basename(options.fileName.replaceAll("\\", "/")).trim();
  if (!fileName || [...fileName].some((character) => character.charCodeAt(0) < 32)) throw new ApiError(422, "投稿文件名无效");
  const suffix = validateUploadMetadata(fileName, options.fileSize, options.contentType);
  return transaction(db, () => {
    const now = utcNowSqlite();
    const active = "status IN ('pending','uploaded','processing') AND (status != 'pending' OR expires_at > ?)";
    let inProgress: Row | null = null;
    if (options.submissionId != null) {
      inProgress = getRow(db, `SELECT id FROM submission_upload_intents WHERE event_id = ? AND replace_submission_id = ? AND ${active}`, options.eventId, options.submissionId, now);
    } else if (options.songId != null) {
      inProgress = getRow(
        db,
        `SELECT id FROM submission_upload_intents WHERE event_id = ? AND user_id = ? AND source_song_id = ? AND replace_submission_id IS NULL AND ${active}`,
        options.eventId,
        options.userId,
        options.songId,
        now,
      );
    }
    if (inProgress) throw new ApiError(409, "上一份投稿仍在服务器处理中，请等待完成并刷新页面后再替换");
    if (
      options.track === "j" &&
      getRow(
        db,
        `SELECT jobs.id FROM submission_processing_jobs jobs JOIN submission_upload_intents intents ON intents.id = jobs.upload_intent_id
         WHERE jobs.event_id = ? AND jobs.user_id = ? AND jobs.status IN ('queued','processing') AND intents.track = 'j'`,
        options.eventId,
        options.userId,
      )
    ) {
      throw new ApiError(409, "已有一个 J 投稿正在后台处理，请等待完成");
    }
    const id = crypto.randomUUID().replaceAll("-", "");
    db.query(
      `INSERT INTO submission_upload_intents (id, event_id, user_id, source_song_id, replace_submission_id, track, file_name, file_size, content_type, object_key, acknowledge_ban_warning, is_admin, status, error_message, expires_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', '', ?, ?, ?)`,
    ).run(
      id,
      options.eventId,
      options.userId,
      options.songId,
      options.submissionId,
      options.track,
      fileName,
      options.fileSize,
      options.contentType,
      `pending/events/${options.eventId}/users/${options.userId}/${id}${suffix}`,
      options.acknowledgeBanWarning ? 1 : 0,
      options.isAdmin ? 1 : 0,
      addSecondsSqlite(getSettings().uploadIntentTtlSeconds),
      now,
      now,
    );
    return loadIntent(db, id)!;
  });
}

async function intentResponse(intent: Row) {
  const contentType = String(intent.content_type);
  return {
    id: intent.id,
    upload_url: await getObjectStore().createUploadUrl(String(intent.id), contentType, String(intent.object_key)),
    method: "PUT",
    headers: { "Content-Type": contentType },
    expires_at: formatNaiveJson(String(intent.expires_at)),
  };
}

export async function createParticipantIntent(db: Database, user: UserRow, input: UploadIntentInput) {
  requireParticipant(user);
  const eventId = currentEventId(db);
  requireSubmissionPhase(db);
  const track = normalizeTrack(input.track);
  const submissionId = input.submission_id ?? null;
  let song: Row | null = null;
  if (submissionId != null) {
    const row = getRow(db, "SELECT * FROM submissions WHERE id = ? AND user_id = ? AND event_id = ?", submissionId, user.id, eventId);
    if (!row) throw new ApiError(404, "投稿不存在");
    if (input.song_id != null && input.song_id !== row.source_song_id) throw new ApiError(422, "替换投稿不能更改关联曲目");
    if (row.source_song_id == null) {
      if (row.track !== "exhibition" || track !== "exhibition") throw new ApiError(422, "独立场外投稿不能改为普通或 J 投稿");
    } else {
      song = eligibleSong(db, eventId, user.id, Number(row.source_song_id)).song;
    }
  } else if (track === "exhibition") {
    song = input.song_id == null ? null : eligibleSong(db, eventId, user.id, input.song_id).song;
  } else {
    if (input.song_id == null) throw new ApiError(422, "普通和 J 投稿必须关联候选曲目");
    song = eligibleSong(db, eventId, user.id, input.song_id).song;
    if (getRow(db, "SELECT id FROM submissions WHERE event_id = ? AND user_id = ? AND source_song_id = ?", eventId, user.id, song.id)) {
      throw new ApiError(409, "该候选已有投稿，请使用替换功能");
    }
  }
  if (song) enforceSongAllowed(db, String(song.song_name), String(song.artist), Boolean(input.acknowledge_ban_warning));
  return intentResponse(
    createUploadIntent(db, {
      eventId,
      userId: user.id,
      songId: song ? Number(song.id) : null,
      submissionId,
      track,
      fileName: input.file_name,
      fileSize: input.file_size,
      contentType: input.content_type,
      acknowledgeBanWarning: Boolean(input.acknowledge_ban_warning),
      isAdmin: false,
    }),
  );
}

export async function createAdminIntent(db: Database, admin: UserRow, submissionId: number, input: UploadIntentInput) {
  const eventId = currentEventId(db);
  const row = getRow(db, "SELECT * FROM submissions WHERE id = ? AND event_id = ?", submissionId, eventId);
  if (!row) throw new ApiError(404, "投稿不存在");
  const track = normalizeTrack(input.track, String(row.track));
  if (row.source_song_id == null && track !== "exhibition") throw new ApiError(422, "独立场外投稿不能改为普通或 J 投稿");
  return intentResponse(
    createUploadIntent(db, {
      eventId,
      userId: admin.id,
      songId: row.source_song_id == null ? null : Number(row.source_song_id),
      submissionId: Number(row.id),
      track,
      fileName: input.file_name,
      fileSize: input.file_size,
      contentType: input.content_type,
      acknowledgeBanWarning: true,
      isAdmin: true,
    }),
  );
}

function ownedIntent(db: Database, intentId: string, user: UserRow, isAdmin: boolean): Row {
  const intent = loadIntent(db, intentId);
  if (!intent || Number(intent.user_id) !== user.id || Boolean(intent.is_admin) !== isAdmin) throw new ApiError(404, "上传意图不存在");
  return intent;
}

function setIntentStatus(db: Database, id: unknown, status: string, message?: string): void {
  db.query("UPDATE submission_upload_intents SET status = ?, error_message = COALESCE(?, error_message), updated_at = ? WHERE id = ?").run(status, message?.slice(0, 500) ?? null, utcNowSqlite(), id);
}

async function rejectIntent(db: Database, intent: Row, detail: string, status = 422): Promise<never> {
  setIntentStatus(db, intent.id, "failed", detail);
  await deleteObjectOrQueue(db, String(intent.object_key));
  throw new ApiError(status, detail);
}

export async function writeLocalIntentContent(db: Database, user: UserRow, intentId: string, request: Request): Promise<void> {
  const store = getObjectStore();
  if (store.backend !== "local") throw new ApiError(404, "本地上传入口未启用");
  const intent = loadIntent(db, intentId);
  if (!intent || Number(intent.user_id) !== user.id) throw new ApiError(404, "上传意图不存在");
  if (intent.is_admin && !canManageSubmissions(user)) throw new ApiError(403, "没有权限执行此操作");
  if (!["pending", "processing"].includes(String(intent.status)) || (intent.status === "pending" && isExpired(String(intent.expires_at)))) {
    throw new ApiError(410, "上传意图已失效");
  }
  if ((request.headers.get("content-type") ?? "").split(";", 1)[0]!.trim() !== intent.content_type) throw new ApiError(422, "上传 Content-Type 与签名不一致");
  const target = store.pathFor(String(intent.object_key));
  mkdirSync(dirname(target), { recursive: true });
  const declared = Number(intent.file_size);
  const handle = await open(target, "w");
  let written = 0;
  try {
    try {
      if (request.body) {
        for await (const chunk of request.body) {
          written += chunk.byteLength;
          if (written > declared || written > maxUploadBytes()) throw new ApiError(413, "上传文件大小超过声明值");
          await handle.write(chunk);
        }
      }
    } finally {
      await handle.close();
    }
    if (written !== declared) throw new ApiError(422, "上传文件大小与声明值不一致");
  } catch (error) {
    rmSync(target, { force: true });
    throw error;
  }
}

export async function confirmIntent(db: Database, user: UserRow, intentId: string, isAdmin: boolean) {
  const intent = ownedIntent(db, intentId, user, isAdmin);
  const existing = jobForIntent(db, intent.id);
  if (existing) return serializeProcessingJob(db, existing, isAdmin);
  if (intent.status !== "pending" || isExpired(String(intent.expires_at))) {
    if (intent.status === "pending") setIntentStatus(db, intent.id, "expired");
    throw new ApiError(410, "上传意图已失效，请重新选择文件");
  }
  if (Number(intent.event_id) !== currentEventId(db)) throw new ApiError(409, "投稿赛事已经变更");
  if (!isAdmin) requireSubmissionPhase(db);
  const store = getObjectStore();
  const info = await store.head(String(intent.object_key)).catch(() => {
    throw new ApiError(409, "R2 中尚未找到完整上传文件，请重试");
  });
  if (info.size !== Number(intent.file_size)) await rejectIntent(db, intent, "R2 对象大小与上传声明不一致");
  if (store.backend === "r2" && info.contentType !== intent.content_type) await rejectIntent(db, intent, "R2 对象 Content-Type 与上传声明不一致");
  const latest = loadIntent(db, intent.id);
  if (!latest) throw new ApiError(404, "上传意图不存在");
  if (latest.status !== "pending" && !jobForIntent(db, intent.id)) throw new ApiError(410, "上传意图已失效，请重新选择文件");
  try {
    return serializeProcessingJob(db, enqueueUploadJob(db, latest), isAdmin);
  } catch (error) {
    if (error instanceof ActiveProcessingJobConflict) return rejectIntent(db, intent, "同一投稿目标已有后台任务，请等待完成后重试", 409);
    throw error;
  }
}

export function intentStatus(db: Database, user: UserRow, intentId: string, isAdmin: boolean) {
  const intent = ownedIntent(db, intentId, user, isAdmin);
  const job = jobForIntent(db, intent.id);
  if (!job) throw new ApiError(409, "上传文件尚未确认入队");
  return serializeProcessingJob(db, job, isAdmin);
}

export async function cancelIntent(db: Database, user: UserRow, intentId: string, isAdmin: boolean): Promise<void> {
  const intent = transaction(db, () => {
    const current = ownedIntent(db, intentId, user, isAdmin);
    if (jobForIntent(db, current.id)) throw new ApiError(409, "文件已经进入后台处理，无法取消");
    if (current.status !== "pending") throw new ApiError(409, "上传已经确认，无法取消");
    setIntentStatus(db, current.id, "cancelled");
    return current;
  });
  await deleteObjectOrQueue(db, String(intent.object_key));
}

/** Deprecated multipart upload: validate and accept synchronously. */
export async function completeLegacyUpload(
  db: Database,
  options: {
    eventId: number;
    userId: number;
    songId: number | null;
    submissionId: number | null;
    track: string;
    file: File;
    acknowledgeBanWarning: boolean;
    isAdmin: boolean;
  },
): Promise<Row> {
  const fileName = posix.basename((options.file.name || "upload").replaceAll("\\", "/"));
  const contentType = archiveContentType(fileName);
  const intent = createUploadIntent(db, { ...options, fileName, fileSize: options.file.size, contentType });
  const objectKey = String(intent.object_key);
  const directory = mkdtempSync(join(tmpdir(), "zppz-legacy-upload-"));
  try {
    const store = getObjectStore();
    const source = join(directory, `upload${extname(fileName).toLowerCase()}`);
    await Bun.write(source, options.file);
    await store.putFile(objectKey, source, contentType);
    const object = await materializedObject(objectKey, extname(fileName).toLowerCase());
    let row: Row;
    try {
      const prepared = await prepareArchive(object.path, join(directory, "assets"));
      row = await promoteSubmission(db, intent, prepared);
    } finally {
      object.cleanup();
    }
    if (getSettings().previewEnabled) {
      await ensurePreviewBundle(db, { eventId: options.eventId, sourceType: "submission", sourceId: Number(row.id), sourceStoragePath: String(row.storage_path), force: true }).catch(
        (error) => console.error("Preview build failed after upload", error),
      );
    }
    drainStorageDeletionsInBackground(db);
    return row;
  } catch (error) {
    const message = error instanceof ApiError ? String(error.detail) : error instanceof ArchiveParseError ? error.message : "上传失败";
    setIntentStatus(db, intent.id, "failed", message);
    await deleteObjectOrQueue(db, objectKey);
    if (error instanceof ArchiveParseError) throw new ApiError(422, error.message);
    throw error;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
