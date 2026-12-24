import { basename } from "node:path";
import type { Database } from "bun:sqlite";
import { getSettings } from "../../core/config.ts";
import { ApiError } from "../../core/errors.ts";
import { utcNowSqlite } from "../../core/time.ts";
import { getObjectStore } from "../storage/objectStorage.ts";
import { enqueueUploadJob, processJob } from "./processing.ts";

const ARCHIVE_CONTENT_TYPES: Record<string, string> = {
  ".zip": "application/zip",
  ".7z": "application/x-7z-compressed",
  ".rar": "application/vnd.rar",
};

export function archiveContentType(fileName: string): string {
  const suffix = fileName.includes(".") ? fileName.slice(fileName.lastIndexOf(".")).toLowerCase() : "";
  const contentType = ARCHIVE_CONTENT_TYPES[suffix];
  if (!contentType) throw new ApiError(400, `不支持的文件类型：${suffix || "无扩展名"}`);
  return contentType;
}

export function validateUploadMetadata(fileName: string, size: number, contentType: string): void {
  const expected = archiveContentType(fileName);
  if (size <= 0) throw new ApiError(422, "文件不能为空");
  if (size > getSettings().maxUploadMb * 1024 * 1024) throw new ApiError(413, `文件不能超过 ${getSettings().maxUploadMb} MB`);
  if (contentType !== expected) throw new ApiError(422, `文件 Content-Type 必须为 ${expected}`);
}

export function formFlag(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  return ["1", "true", "yes", "on"].includes(String(value ?? "").trim().toLowerCase());
}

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
): Promise<Record<string, unknown>> {
  const fileName = basename(options.file.name || "upload");
  const bytes = Buffer.from(await options.file.arrayBuffer());
  const contentType = archiveContentType(fileName);
  validateUploadMetadata(fileName, bytes.length, contentType);
  const id = crypto.randomUUID().replaceAll("-", "");
  const objectKey = `events/${options.eventId}/uploads/${id}/${fileName}`;
  const expires = new Date(Date.now() + getSettings().uploadIntentTtlSeconds * 1000).toISOString().replace("T", " ").replace("Z", "");
  const now = utcNowSqlite();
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
    bytes.length,
    contentType,
    objectKey,
    options.acknowledgeBanWarning ? 1 : 0,
    options.isAdmin ? 1 : 0,
    expires,
    now,
    now,
  );
  await getObjectStore().putBytes(objectKey, bytes, contentType);
  const intent = db.query("SELECT * FROM submission_upload_intents WHERE id = ?").get(id) as Record<string, unknown>;
  const job = enqueueUploadJob(db, intent, { emit: false });
  db.query("UPDATE submission_processing_jobs SET status='processing', attempts=attempts+1, lease_until=?, updated_at=? WHERE id=?").run(
    new Date(Date.now() + 20 * 60 * 1000).toISOString().replace("T", " ").replace("Z", ""),
    utcNowSqlite(),
    job.id,
  );
  await processJob(String(job.id), { emit: false });
  const finished = db.query("SELECT * FROM submission_processing_jobs WHERE id = ?").get(job.id as string) as Record<string, unknown>;
  db.query("DELETE FROM submission_processing_jobs WHERE id = ?").run(job.id);
  if (finished.status !== "completed" || finished.result_submission_id == null) {
    throw new ApiError(422, String(finished.error_message || "上传校验失败"));
  }
  return db.query("SELECT * FROM submissions WHERE id = ?").get(finished.result_submission_id as number) as Record<string, unknown>;
}
