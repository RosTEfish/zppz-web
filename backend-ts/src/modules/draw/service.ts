import type { Database } from "bun:sqlite";
import { ApiError } from "../../core/errors.ts";
import { parseSqliteUtc, utcNowSqlite } from "../../core/time.ts";
import { getPhaseStatus } from "../events/phasePolicy.ts";
import { recordSources } from "../realtime/outbox.ts";
import { transaction } from "../../db/client.ts";
import { currentEventId } from "../../http/helpers.ts";

const DRAW_CATEGORIES = ["A", "B", "C"];

function shuffle<T>(items: T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy;
}

export function getDrawResults(db: Database, userId?: number) {
  const eventId = currentEventId(db);
  if (userId != null) {
    return db
      .query("SELECT * FROM draw_assignments WHERE event_id = ? AND assigned_to_id = ? AND status = 'active' ORDER BY id")
      .all(eventId, userId) as Array<Record<string, unknown>>;
  }
  return db.query("SELECT * FROM draw_assignments WHERE event_id = ? AND status = 'active' ORDER BY id").all(eventId) as Array<
    Record<string, unknown>
  >;
}

function hasCompleteAllocation(db: Database, eventId: number): boolean {
  const participants = db.query("SELECT id FROM users WHERE identity = 'participant' AND is_active = 1").all() as Array<{ id: number }>;
  if (!participants.length) return false;
  const settings = db.query("SELECT draw_songs_per_participant FROM event_settings WHERE event_id = ?").get(eventId) as {
    draw_songs_per_participant: number;
  };
  const perUser = Math.max(settings.draw_songs_per_participant, 1);
  const rows = db
    .query("SELECT assigned_to_id, song_id FROM draw_assignments WHERE event_id = ? AND status = 'active'")
    .all(eventId) as Array<{ assigned_to_id: number; song_id: number }>;
  if (rows.length !== participants.length * perUser) return false;
  const ids = new Set(participants.map((row) => row.id));
  const songs = new Set<number>();
  const counts = new Map<number, number>();
  for (const row of rows) {
    if (!ids.has(row.assigned_to_id) || songs.has(row.song_id)) return false;
    songs.add(row.song_id);
    counts.set(row.assigned_to_id, (counts.get(row.assigned_to_id) ?? 0) + 1);
  }
  return participants.every((row) => counts.get(row.id) === perUser);
}

function drawIsDue(db: Database, eventId: number): boolean {
  const phase = getPhaseStatus(db);
  const registration = db.query("SELECT ends_at FROM event_phases WHERE event_id = ? AND phase = 'registration'").get(eventId) as
    | { ends_at: string }
    | null;
  if (registration) {
    const ends = parseSqliteUtc(registration.ends_at);
    if (ends && ends.getTime() > Date.now()) return false;
  }
  const hasSubmission =
    db.query("SELECT id FROM submissions WHERE event_id = ? LIMIT 1").get(eventId) ||
    db.query("SELECT id FROM j_track_submissions WHERE event_id = ? LIMIT 1").get(eventId);
  if (hasSubmission) return false;
  if (phase.active_phase === "submission_1" || phase.active_phase === "submission_2" || phase.active_phase === "submission_buffer") return true;
  const settings = db.query("SELECT phase_mode FROM event_settings WHERE event_id = ?").get(eventId) as { phase_mode: string };
  if (settings.phase_mode !== "auto") return false;
  const guess = db.query("SELECT starts_at FROM event_phases WHERE event_id = ? AND phase = 'guess'").get(eventId) as { starts_at: string } | null;
  if (guess) {
    const starts = parseSqliteUtc(guess.starts_at);
    return Boolean(starts && starts.getTime() > Date.now());
  }
  return false;
}

/** Reallocates every participant or, on any error, leaves the previous allocation in place. */
export function runDraw(db: Database, allowRedraw = true) {
  return transaction(db, () => allocate(db, allowRedraw));
}

function allocate(db: Database, allowRedraw: boolean) {
  const eventId = currentEventId(db);
  const phase = getPhaseStatus(db);
  if (allowRedraw && phase.active_phase !== "submission_1") {
    throw new ApiError(409, "仅投稿一阶段可以重新全局分配");
  }
  const participants = db.query("SELECT id FROM users WHERE identity = 'participant' AND is_active = 1 ORDER BY id").all() as Array<{ id: number }>;
  const songs = db
    .query(
      "SELECT songs.* FROM songs JOIN users ON users.id = songs.submitted_by_id WHERE songs.event_id = ? AND users.identity IN ('participant', 'audience')",
    )
    .all(eventId) as Array<Record<string, unknown>>;
  if (!participants.length) throw new ApiError(400, "没有可参与全局分配的选手");
  if (!songs.length) throw new ApiError(400, "曲池为空");
  const complete = hasCompleteAllocation(db, eventId);
  if (complete && !allowRedraw) return getDrawResults(db);
  if (!complete && !allowRedraw && db.query("SELECT id FROM draw_assignments WHERE event_id = ? AND status = 'active' LIMIT 1").get(eventId)) {
    throw new ApiError(409, "已有不完整分配，请由管理员手动重新全局分配");
  }
  db.query("UPDATE draw_assignments SET status = 'returned', updated_at = ? WHERE event_id = ? AND status = 'active'").run(utcNowSqlite(), eventId);
  const settings = db.query("SELECT * FROM event_settings WHERE event_id = ?").get(eventId) as Record<string, number>;
  const perUser = Math.max(Number(settings.draw_songs_per_participant), 1);
  const slots = participants.flatMap((participant) => Array.from({ length: perUser }, (_, slot) => [participant.id, slot] as const));
  if (songs.length < slots.length) throw new ApiError(409, "曲池曲目数量不足，无法完成全局分配");
  const available = songs.map((song) => Number(song.id));
  const songById = new Map(songs.map((song) => [Number(song.id), song]));
  const categoryOrder = new Map<number, string[]>();
  const candidates: number[][] = [];
  for (const [userId, slot] of slots) {
    if (!categoryOrder.has(userId)) categoryOrder.set(userId, shuffle(DRAW_CATEGORIES));
    const choices = available.filter((songId) => Number(songById.get(songId)!.submitted_by_id) !== userId);
    const preferredCategory = categoryOrder.get(userId)![slot % DRAW_CATEGORIES.length]!;
    const preferred = shuffle(choices.filter((songId) => String(songById.get(songId)!.song_type).toUpperCase() === preferredCategory));
    const fallback = shuffle(choices.filter((songId) => String(songById.get(songId)!.song_type).toUpperCase() !== preferredCategory));
    candidates.push([...preferred, ...fallback]);
  }
  const songToSlot = new Map<number, number>();
  const assign = (slotIndex: number, visited: Set<number>): boolean => {
    for (const songId of candidates[slotIndex]!) {
      if (visited.has(songId)) continue;
      visited.add(songId);
      const previous = songToSlot.get(songId);
      if (previous == null || assign(previous, visited)) {
        songToSlot.set(songId, slotIndex);
        return true;
      }
    }
    return false;
  };
  for (const slotIndex of shuffle(slots.map((_, index) => index))) {
    if (!assign(slotIndex, new Set())) throw new ApiError(409, "排除自投曲目后无法完成全局分配");
  }
  const now = utcNowSqlite();
  const slotToSong = new Map([...songToSlot.entries()].map(([songId, slot]) => [slot, songId]));
  for (let slotIndex = 0; slotIndex < slots.length; slotIndex += 1) {
    const [userId] = slots[slotIndex]!;
    db.query(
      "INSERT INTO draw_assignments (event_id, assigned_to_id, song_id, status, draw_kind, created_at, updated_at) VALUES (?, ?, ?, 'active', 'initial', ?, ?)",
    ).run(eventId, userId, slotToSong.get(slotIndex)!, now, now);
  }
  recordSources(db, "draw.reveal", ["DrawAssignment"]);
  return getDrawResults(db);
}

export function ensureGlobalDraw(db: Database): void {
  const eventId = currentEventId(db);
  if (!drawIsDue(db, eventId)) return;
  if (hasCompleteAllocation(db, eventId)) return;
  const phase = getPhaseStatus(db);
  if ((phase.active_phase === "submission_2" || phase.active_phase === "submission_buffer") && db.query("SELECT id FROM draw_assignments WHERE event_id = ? AND status = 'active' LIMIT 1").get(eventId)) {
    return;
  }
  runDraw(db, false);
}

export function drawForUser(): never {
  throw new ApiError(410, "个人抽取已取消，请等待全局分配");
}

/** Reject when an active account has submitted fewer songs than its limit. */
export function assertSongPoolComplete(db: Database, eventId: number, limits: { participant: number; audience: number }): void {
  const incomplete = db
    .query(
      `SELECT * FROM (
         SELECT user_code AS code,
           (SELECT COUNT(*) FROM songs WHERE songs.event_id = ? AND songs.submitted_by_id = users.id) AS count,
           CASE identity WHEN 'participant' THEN ? ELSE ? END AS required
         FROM users WHERE is_active = 1 AND identity IN ('participant', 'audience')
       ) WHERE count < required ORDER BY code`,
    )
    .all(eventId, limits.participant, limits.audience) as Array<{ code: string; count: number; required: number }>;
  if (!incomplete.length) return;
  const preview = incomplete
    .slice(0, 10)
    .map((user) => `${user.code}（${user.count}/${user.required}）`)
    .join("、");
  throw new ApiError(409, `以下账号尚未投满曲池：${preview}${incomplete.length > 10 ? ` 等 ${incomplete.length} 人` : ""}`);
}
