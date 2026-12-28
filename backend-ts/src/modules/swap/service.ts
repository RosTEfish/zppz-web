import type { Database } from "bun:sqlite";
import { ApiError } from "../../core/errors.ts";
import { formatNaiveJson, parseSqliteUtc, utcNowSqlite } from "../../core/time.ts";
import { transaction } from "../../db/client.ts";
import { getPhaseStatus } from "../events/phasePolicy.ts";
import { ensureGlobalDraw, shuffle } from "../draw/service.ts";
import { recordSources } from "../realtime/outbox.ts";
import { currentEventId, serializeSong } from "../../http/helpers.ts";
import { loadUserWithRoles } from "../../core/session.ts";
import { publicUserPayload, userPayload, type UserRow } from "../../core/roles.ts";

function stage2Window(db: Database, eventId: number): [string, string] {
  const phases = db
    .query("SELECT * FROM event_phases WHERE event_id = ? AND phase IN ('submission_2', 'submission_buffer')")
    .all(eventId) as Array<{ starts_at: string; ends_at: string; phase: string }>;
  if (!phases.some((row) => row.phase === "submission_2")) throw new ApiError(409, "尚未配置 Stage2 时间");
  const starts = phases.map((row) => row.starts_at).sort()[0]!;
  const ends = phases.map((row) => row.ends_at).sort().at(-1)!;
  return [starts, ends];
}

/** Keep the window of the open round equal to the scheduled swap phases. Returns whether it moved. */
export function moveOpenSwapWindow(db: Database, eventId: number): boolean {
  const round = db.query("SELECT id FROM swap_rounds WHERE event_id = ? AND round_kind = 'continuous' AND status = 'open'").get(eventId) as { id: number } | null;
  if (!round || !db.query("SELECT id FROM event_phases WHERE event_id = ? AND phase = 'submission_2'").get(eventId)) return false;
  const [start, end] = stage2Window(db, eventId);
  return (
    db
      .query("UPDATE swap_rounds SET starts_at = ?1, roll_ends_at = ?2, updated_at = ?3 WHERE id = ?4 AND (starts_at IS NOT ?1 OR roll_ends_at IS NOT ?2)")
      .run(start, end, utcNowSqlite(), round.id).changes > 0
  );
}

export function ensureContinuousRound(db: Database, eventId: number) {
  const existing = db
    .query("SELECT * FROM swap_rounds WHERE event_id = ? AND round_kind = 'continuous' ORDER BY round_number DESC, id DESC LIMIT 1")
    .get(eventId) as Record<string, unknown> | null;
  const [start, end] = stage2Window(db, eventId);
  if (existing && existing.status === "open") {
    moveOpenSwapWindow(db, eventId);
    return db.query("SELECT * FROM swap_rounds WHERE id = ?").get(existing.id as number) as Record<string, unknown>;
  }
  const maxRound = (db.query("SELECT MAX(round_number) AS n FROM swap_rounds WHERE event_id = ?").get(eventId) as { n: number | null }).n ?? 0;
  const now = utcNowSqlite();
  db.query(
    "INSERT INTO swap_rounds (event_id, round_number, starts_at, ends_at, roll_ends_at, round_kind, status, random_seed, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'continuous', 'open', ?, ?, ?)",
  ).run(eventId, maxRound + 1, start, end, end, crypto.randomUUID().replaceAll("-", ""), now, now);
  return db.query("SELECT * FROM swap_rounds WHERE event_id = ? ORDER BY id DESC LIMIT 1").get(eventId) as Record<string, unknown>;
}

function roundEnd(round: Record<string, unknown>): string {
  return String(round.roll_ends_at || round.ends_at);
}

function roundIsOpen(round: Record<string, unknown>): boolean {
  return round.status === "open" && (parseSqliteUtc(roundEnd(round))?.getTime() ?? 0) > Date.now();
}

function roundTimes(round: Record<string, unknown>) {
  return {
    starts_at: formatNaiveJson(String(round.starts_at)),
    ends_at: formatNaiveJson(roundEnd(round)),
    finalized_at: formatNaiveJson(round.finalized_at as string | null),
  };
}

function assignmentPayload(db: Database, row: Record<string, unknown> | null, includePrivate = false) {
  if (!row) return null;
  const song = db.query("SELECT * FROM songs WHERE id = ?").get(row.song_id as number) as Record<string, unknown>;
  const payload: Record<string, unknown> = {
    id: row.id,
    song: serializeSong(db, song, includePrivate),
    status: row.status,
    draw_kind: row.draw_kind,
    replaces_assignment_id: row.replaces_assignment_id,
    created_at: formatNaiveJson(String(row.created_at)),
  };
  if (includePrivate) {
    const user = loadUserWithRoles(db, Number(row.assigned_to_id));
    if (user) payload.assigned_to = userPayload(user);
  }
  return payload;
}

function rollPayload(db: Database, request: Record<string, unknown> | null, includeUser = false) {
  if (!request) return null;
  const items = db.query("SELECT * FROM swap_request_items WHERE request_id = ? ORDER BY position").all(request.id as number) as Array<
    Record<string, unknown>
  >;
  const payload: Record<string, unknown> = {
    id: request.id,
    round_id: request.round_id,
    status: request.status,
    created_at: formatNaiveJson(String(request.created_at)),
    items: items.map((item) => ({
      id: item.id,
      position: item.position,
      original: assignmentPayload(
        db,
        db.query("SELECT * FROM draw_assignments WHERE id = ?").get(item.original_assignment_id as number) as Record<string, unknown>,
        includeUser,
      ),
      replacement: item.replacement_assignment_id
        ? assignmentPayload(
            db,
            db.query("SELECT * FROM draw_assignments WHERE id = ?").get(item.replacement_assignment_id as number) as Record<string, unknown>,
            includeUser,
          )
        : null,
    })),
  };
  if (includeUser) {
    const user = loadUserWithRoles(db, Number(request.user_id));
    if (user) payload.user = userPayload(user);
  }
  return payload;
}

export function mySwapPayload(db: Database, user: UserRow) {
  const eventId = currentEventId(db);
  const phase = getPhaseStatus(db);
  if (phase.capabilities.submission) {
    ensureGlobalDraw(db);
  }
  const round = db
    .query("SELECT * FROM swap_rounds WHERE event_id = ? AND round_kind = 'continuous' ORDER BY round_number DESC, id DESC LIMIT 1")
    .get(eventId) as Record<string, unknown> | null;
  const requests = round
    ? (db.query("SELECT * FROM swap_requests WHERE round_id = ? AND user_id = ? AND status = 'completed' ORDER BY id").all(round.id as number, user.id) as Array<
        Record<string, unknown>
      >)
    : [];
  const lastRoll = requests.at(-1) ?? null;
  const active =
    user.identity === "participant"
      ? (db
          .query("SELECT * FROM draw_assignments WHERE event_id = ? AND assigned_to_id = ? AND status = 'active' ORDER BY created_at, id")
          .all(eventId, user.id) as Array<Record<string, unknown>>)
      : [];
  const submitted = new Set(
    (
      db.query("SELECT source_song_id FROM submissions WHERE event_id = ? AND user_id = ? AND source_song_id IS NOT NULL").all(eventId, user.id) as Array<{
        source_song_id: number;
      }>
    ).map((row) => row.source_song_id),
  );
  const open = !round || roundIsOpen(round);
  return {
    is_open: phase.capabilities.swap && open,
    active_phase: phase.active_phase,
    round: round
      ? {
          id: round.id,
          status: round.status,
          round_kind: round.round_kind,
          ...roundTimes(round),
          roll_count: requests.length,
        }
      : null,
    assignments: active.map((row) => ({
      ...(assignmentPayload(db, row) ?? {}),
      selected: false,
      can_swap: !submitted.has(Number(row.song_id)),
      has_submission: submitted.has(Number(row.song_id)),
    })),
    last_roll: rollPayload(db, lastRoll),
  };
}

export function rollForUser(db: Database, user: UserRow, assignmentIds: number[], mode = "return_and_draw") {
  transaction(db, () => roll(db, user, assignmentIds, mode));
  return mySwapPayload(db, user);
}

function roll(db: Database, user: UserRow, assignmentIds: number[], mode: string): void {
  if (user.identity !== "participant") throw new ApiError(403, "只有参赛者可以换曲");
  if (!assignmentIds.length || new Set(assignmentIds).size !== assignmentIds.length) throw new ApiError(422, "请选择不重复的当前曲目");
  const eventId = currentEventId(db);
  if (!getPhaseStatus(db).capabilities.swap) throw new ApiError(409, "当前不在 Stage2 换曲时间");
  ensureGlobalDraw(db);
  const round = ensureContinuousRound(db, eventId);
  if (!roundIsOpen(round)) throw new ApiError(409, "Stage2 换曲时间已结束");
  const assignments = assignmentIds.map((id) => db.query("SELECT * FROM draw_assignments WHERE id = ? AND event_id = ? AND assigned_to_id = ? AND status = 'active'").get(id, eventId, user.id) as Record<string, unknown> | null);
  if (assignments.some((row) => !row)) throw new ApiError(409, "部分曲目已失效，请刷新后重试");
  const songIds = assignments.map((row) => Number(row!.song_id));
  const submitted = db
    .query(`SELECT source_song_id FROM submissions WHERE event_id = ? AND user_id = ? AND source_song_id IN (${songIds.join(",")})`)
    .all(eventId, user.id);
  if (submitted.length) throw new ApiError(409, "已投稿曲目不能换曲，请先删除对应投稿");
  const drawReplacement = mode !== "return_only";
  let chosen: Array<Record<string, unknown>> = [];
  if (drawReplacement) {
    const occupied = new Set(
      (
        db.query("SELECT id, song_id FROM draw_assignments WHERE event_id = ? AND status = 'active'").all(eventId) as Array<{ id: number; song_id: number }>
      )
        .filter((row) => !assignmentIds.includes(row.id))
        .map((row) => row.song_id),
    );
    const excluded = new Set(
      (db.query("SELECT song_id FROM swap_excluded_songs WHERE event_id = ? AND user_id = ?").all(eventId, user.id) as Array<{ song_id: number }>).map(
        (row) => row.song_id,
      ),
    );
    for (const songId of songIds) excluded.add(songId);
    const pool = (db.query("SELECT * FROM songs WHERE event_id = ?").all(eventId) as Array<Record<string, unknown>>).filter(
      (song) => !occupied.has(Number(song.id)) && !excluded.has(Number(song.id)) && Number(song.submitted_by_id) !== user.id,
    );
    if (pool.length < assignments.length) throw new ApiError(409, "换曲池中没有足够的新曲目");
    chosen = shuffle(pool).slice(0, assignments.length);
  }
  const now = utcNowSqlite();
  for (const original of assignments) {
    db.query("UPDATE draw_assignments SET status = 'returned', updated_at = ? WHERE id = ?").run(now, original!.id);
  }
  db.query("INSERT INTO swap_requests (round_id, user_id, status, error_message, created_at, updated_at) VALUES (?, ?, 'completed', '', ?, ?)").run(
    round.id,
    user.id,
    now,
    now,
  );
  const request = db.query("SELECT * FROM swap_requests WHERE user_id = ? ORDER BY id DESC LIMIT 1").get(user.id) as Record<string, unknown>;
  assignments.forEach((original, position) => {
    const exists = db
      .query("SELECT id FROM swap_excluded_songs WHERE event_id = ? AND user_id = ? AND song_id = ?")
      .get(eventId, user.id, original!.song_id);
    if (!exists) {
      db.query("INSERT INTO swap_excluded_songs (event_id, user_id, song_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(
        eventId,
        user.id,
        original!.song_id,
        now,
        now,
      );
    }
    let replacementId: number | null = null;
    if (drawReplacement) {
      db.query(
        "INSERT INTO draw_assignments (event_id, assigned_to_id, song_id, status, draw_kind, replaces_assignment_id, created_at, updated_at) VALUES (?, ?, ?, 'active', 'swap', ?, ?, ?)",
      ).run(eventId, user.id, chosen[position]!.id, original!.id, now, now);
      replacementId = Number((db.query("SELECT id FROM draw_assignments WHERE assigned_to_id = ? ORDER BY id DESC LIMIT 1").get(user.id) as { id: number }).id);
    }
    db.query(
      "INSERT INTO swap_request_items (request_id, original_assignment_id, replacement_assignment_id, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(request.id, original!.id, replacementId, position, now, now);
  });
  recordSources(db, "swap.updated", ["SwapRequest", "SwapRequestItem", "SwapExcludedSong", "SwapRound"]);
  recordSources(db, "draw.reveal", ["DrawAssignment"]);
}

export function swapAudit(db: Database) {
  const eventId = currentEventId(db);
  const rounds = db.query("SELECT * FROM swap_rounds WHERE event_id = ? ORDER BY round_number DESC, id DESC").all(eventId) as Array<Record<string, unknown>>;
  const current = rounds[0] ?? null;
  const requests = db
    .query("SELECT swap_requests.* FROM swap_requests JOIN swap_rounds ON swap_rounds.id = swap_requests.round_id WHERE swap_rounds.event_id = ? ORDER BY swap_requests.id DESC")
    .all(eventId) as Array<Record<string, unknown>>;
  return {
    message: current && current.round_kind === "continuous" ? "连续换曲记录" : "历史换曲记录",
    round: current
      ? {
          id: current.id,
          status: current.status,
          round_kind: current.round_kind,
          ...roundTimes(current),
          random_seed: current.random_seed,
          roll_count: requests.filter((row) => row.status === "completed").length,
        }
      : null,
    rounds: rounds.map((round) => ({
      id: round.id,
      status: round.status,
      round_kind: round.round_kind,
      ...roundTimes(round),
      random_seed: round.random_seed,
      roll_count: (db.query("SELECT COUNT(*) AS n FROM swap_requests WHERE round_id = ? AND status = 'completed'").get(round.id as number) as { n: number }).n,
    })),
    requests: requests.map((request) => rollPayload(db, request, true)),
  };
}

void publicUserPayload;
