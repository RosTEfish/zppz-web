import { extname } from "node:path";
import type { Database } from "bun:sqlite";
import { ApiError } from "../../core/errors.ts";
import { hasAdminAccess, hasRole, type UserRow } from "../../core/roles.ts";
import { utcNowSqlite } from "../../core/time.ts";
import { allRows, getRow, isConstraintError, transaction, type Row } from "../../db/client.ts";
import { deleteCoverPaths } from "../assets/sync.ts";
import { can, getPhaseStatus } from "../events/phasePolicy.ts";
import { archiveHasReadme, isReadmeMember } from "../guessGame/importer.ts";
import { deleteSourceCharts } from "../guessGame/sync.ts";
import { deletePreviewBundle } from "../preview/service.ts";
import { recordJobEvent, recordSources } from "../realtime/outbox.ts";
import { drainStorageDeletions, enqueueStorageDeletion, extractedObjectKeys, isExtractedStorage, loadManifest } from "../storage/chartStorage.ts";
import { materializedObject } from "../storage/objectStorage.ts";

export const TRACK_VALUES = ["normal", "j", "exhibition"];

export function requireParticipant(user: { identity: string }): void {
  if (user.identity !== "participant") throw new ApiError(403, "仅参赛者可以上传投稿");
}

export function requireSubmissionPhase(db: Database): void {
  if (!can(getPhaseStatus(db), "submission")) throw new ApiError(409, "投稿尚未开放");
}

export function canManageSubmissions(user: UserRow): boolean {
  return hasAdminAccess(user) || hasRole(user, "pool_editor");
}

export function normalizeTrack(track: unknown, fallback = "normal"): string {
  const value = String(track || fallback).trim().toLowerCase();
  if (!TRACK_VALUES.includes(value)) throw new ApiError(422, "投稿类型必须为 normal、j 或 exhibition");
  return value;
}

export function eligibleSong(db: Database, eventId: number, userId: number, songId: number): { song: Row; sourceKind: string } {
  const song = getRow(db, "SELECT * FROM songs WHERE id = ? AND event_id = ?", songId, eventId);
  if (!song) throw new ApiError(404, "候选曲目不存在");
  if (Number(song.submitted_by_id) === userId) return { song, sourceKind: "self" };
  const assignment = getRow(db, "SELECT id FROM draw_assignments WHERE event_id = ? AND assigned_to_id = ? AND song_id = ? AND status = 'active'", eventId, userId, songId);
  if (!assignment) throw new ApiError(403, "该曲目不在你的投稿候选中");
  return { song, sourceKind: "assigned" };
}

export function requireNoOtherJTrack(db: Database, eventId: number, userId: number, excludeId: number | null = null): void {
  const existing = getRow(db, "SELECT id FROM submissions WHERE event_id = ? AND user_id = ? AND track = 'j' AND id IS NOT ?", eventId, userId, excludeId);
  if (existing) throw new ApiError(409, "每位参赛者只能提交一个 J 投稿包");
}

export function moveSubmissionTrack(db: Database, row: Row, nextTrack: string, sourceKind: string): Row {
  try {
    return transaction(db, () => {
      const now = utcNowSqlite();
      const previous = String(row.track);
      if (nextTrack === "j") requireNoOtherJTrack(db, Number(row.event_id), Number(row.user_id), Number(row.id));
      db.query("UPDATE submissions SET track = ?, source_kind = ?, updated_at = ? WHERE id = ?").run(nextTrack, sourceKind, now, row.id);
      if (previous !== nextTrack) {
        db.query("UPDATE guess_charts SET source_submission_type = ?, lane = ?, updated_at = ? WHERE event_id = ? AND source_submission_type = ? AND source_submission_id = ?").run(
          nextTrack,
          nextTrack,
          now,
          row.event_id,
          previous,
          row.id,
        );
        db.query("UPDATE import_issues SET source_type = ?, updated_at = ? WHERE event_id = ? AND source_type = ? AND source_id = ?").run(nextTrack, now, row.event_id, previous, row.id);
        recordSources(db, "guess.state", ["GuessChart"]);
      }
      return getRow(db, "SELECT * FROM submissions WHERE id = ?", row.id)!;
    });
  } catch (error) {
    if (isConstraintError(error)) throw new ApiError(409, "J 赛道切换冲突，请刷新页面后重试");
    throw error;
  }
}

export async function deleteSubmissions(db: Database, rows: Row[]): Promise<void> {
  const keys: string[] = [];
  for (const row of rows) {
    keys.push(...(await extractedObjectKeys(String(row.storage_path))));
    if (row.public_storage_path) keys.push(String(row.public_storage_path));
  }
  const covers: string[] = [];
  transaction(db, () => {
    const now = utcNowSqlite();
    for (const row of rows) {
      const message = "投稿已删除，后台任务已取消";
      const jobs = allRows(db, "SELECT * FROM submission_processing_jobs WHERE status IN ('queued','processing') AND (replace_submission_id = ? OR result_submission_id = ?)", row.id, row.id);
      for (const job of jobs) {
        db.query(
          "UPDATE submission_processing_jobs SET status = 'cancelled', finished_at = ?, lease_until = NULL, next_attempt_at = NULL, error_code = 'source_deleted', error_message = ?, updated_at = ? WHERE id = ?",
        ).run(now, message, now, job.id);
        recordJobEvent(db, { id: job.id, status: "cancelled", stage: job.stage, user_id: job.user_id });
        const intent = job.upload_intent_id ? getRow(db, "SELECT * FROM submission_upload_intents WHERE id = ?", job.upload_intent_id) : null;
        if (intent) {
          db.query("UPDATE submission_upload_intents SET status = 'cancelled', error_message = ?, updated_at = ? WHERE id = ?").run(message, now, intent.id);
          enqueueStorageDeletion(db, String(intent.object_key));
        }
      }
      covers.push(...deleteSourceCharts(db, Number(row.event_id), String(row.track), Number(row.id)).coverPaths);
      deletePreviewBundle(db, Number(row.event_id), "submission", Number(row.id));
      db.query("DELETE FROM submissions WHERE id = ?").run(row.id);
    }
    for (const key of keys) enqueueStorageDeletion(db, key);
    recordSources(db, "guess.state", ["GuessChart"]);
  });
  await drainStorageDeletions(db);
  deleteCoverPaths(covers);
}

/** Fill `has_readme` for rows uploaded before the flag existed. Unreadable sources stay unset. */
export async function backfillReadmeFlags(db: Database, rows: Row[]): Promise<void> {
  for (const row of rows) {
    if (row.has_readme != null) continue;
    try {
      const storagePath = String(row.storage_path);
      let hasReadme: boolean;
      if (isExtractedStorage(storagePath)) {
        hasReadme = (await loadManifest(storagePath)).members.some((member) => isReadmeMember(member.name));
      } else {
        const object = await materializedObject(storagePath, extname(storagePath).toLowerCase());
        try {
          hasReadme = archiveHasReadme(object.path);
        } finally {
          object.cleanup();
        }
      }
      row.has_readme = hasReadme ? 1 : 0;
      db.query("UPDATE submissions SET has_readme = ? WHERE id = ?").run(row.has_readme, row.id);
    } catch {
      continue;
    }
  }
}
