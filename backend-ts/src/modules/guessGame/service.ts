import type { Database } from "bun:sqlite";
import { ApiError } from "../../core/errors.ts";
import type { UserRow } from "../../core/roles.ts";
import { utcNowSqlite } from "../../core/time.ts";
import { allRows, getRow, transaction, type Row } from "../../db/client.ts";
import { currentEventId } from "../../http/helpers.ts";
import { ALWAYS_PUBLIC_CHART_SOURCE_TYPES, can, getPhaseStatus } from "../events/phasePolicy.ts";
import { recordSources } from "../realtime/outbox.ts";

const GUESSABLE_TYPES = ["normal", "j"];

/** Hidden charts and charts from other events are both 404, so normal submissions cannot be enumerated. */
export function visibleChart(db: Database, chartId: number): Row {
  const chart = getRow(db, "SELECT * FROM guess_charts WHERE id = ? AND event_id = ?", chartId, currentEventId(db));
  if (!chart || (!ALWAYS_PUBLIC_CHART_SOURCE_TYPES.has(String(chart.source_submission_type)) && !can(getPhaseStatus(db), "normal_submission_public"))) {
    throw new ApiError(404, "谱面不存在");
  }
  return chart;
}

/** Levels of one submission share a guess. Same-title charts from different people stay separate. */
export function chartGroupIdentity(chart: Row): string {
  return chart.source_submission_id == null ? `chart:${chart.id}` : `submission:${chart.source_submission_type}:${chart.source_submission_id}`;
}

function groupChartIds(db: Database, chart: Row): number[] {
  if (chart.source_submission_id == null) return [Number(chart.id)];
  return allRows(
    db,
    "SELECT id FROM guess_charts WHERE event_id = ? AND source_submission_type = ? AND source_submission_id = ? ORDER BY id",
    chart.event_id,
    chart.source_submission_type,
    chart.source_submission_id,
  ).map((row) => Number(row.id));
}

function authorCandidates(db: Database, eventId: number): Row[] {
  return allRows(
    db,
    `SELECT users.id AS user_id, COALESCE(NULLIF(TRIM(candidates.display_id), ''), users.user_code) AS display_id
     FROM guess_author_candidates candidates JOIN users ON users.id = candidates.user_id
     WHERE candidates.event_id = ? AND users.identity = 'participant' AND users.is_active = 1 ORDER BY users.user_code`,
    eventId,
  );
}

/** Replace the event's candidate list. Display names must be unique among all active participants, listed or not. */
export function saveAuthorCandidates(db: Database, rows: Array<{ user_id: number; display_id?: string }>): number {
  const displayNames = new Map(rows.map((row) => [row.user_id, (row.display_id ?? "").trim()]));
  if (displayNames.size !== rows.length) throw new ApiError(400, "谱师展示 ID 配置不能重复");
  transaction(db, () => {
    const eligible = allRows(db, "SELECT id, user_code FROM users WHERE identity = 'participant' AND is_active = 1");
    const eligibleIds = new Set(eligible.map((user) => user.id));
    if (rows.some((row) => !eligibleIds.has(row.user_id))) throw new ApiError(400, "账号不在当前启用的观众或参赛者中");
    if (new Set(eligible.map((user) => displayNames.get(Number(user.id)) || user.user_code)).size !== eligible.length) throw new ApiError(400, "谱师展示 ID 不能重复");
    const eventId = currentEventId(db);
    const now = utcNowSqlite();
    db.query("DELETE FROM guess_author_candidates WHERE event_id = ?").run(eventId);
    for (const [userId, displayId] of displayNames) {
      db.query("INSERT INTO guess_author_candidates (event_id, user_id, display_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(eventId, userId, displayId, now, now);
    }
    recordSources(db, "guess.state", ["GuessAuthorCandidate"]);
  });
  return rows.length;
}

export function designerGuessOverview(db: Database, user: UserRow | null) {
  const status = getPhaseStatus(db);
  // Hidden normal chart IDs are part of the embargo too.
  if (!user || !can(status, "normal_submission_public")) return { can_guess: false, candidates: [], states: [] };
  const eventId = currentEventId(db);
  const charts = allRows(db, "SELECT * FROM guess_charts WHERE event_id = ? AND source_submission_type IN ('normal','j') ORDER BY id", eventId);
  const guesses = allRows(
    db,
    `SELECT guess_charts.*, guesses.guessed_user_id FROM guess_author_guesses guesses JOIN guess_charts ON guess_charts.id = guesses.chart_id
     WHERE guess_charts.event_id = ? AND guesses.user_id = ? ORDER BY guesses.updated_at`,
    eventId,
    user.id,
  );
  const guessedByGroup = new Map(guesses.map((row) => [chartGroupIdentity(row), row.guessed_user_id]));
  return {
    can_guess: can(status, "author_guess"),
    candidates: authorCandidates(db, eventId),
    states: charts.map((chart) => ({ chart_id: chart.id, guessed_user_id: guessedByGroup.get(chartGroupIdentity(chart)) ?? null })),
  };
}

export function authorGuessState(db: Database, user: UserRow | null, chartId: number) {
  const chart = visibleChart(db, chartId);
  const status = getPhaseStatus(db);
  const canView = Boolean(user) && GUESSABLE_TYPES.includes(String(chart.source_submission_type)) && can(status, "normal_submission_public");
  const ids = groupChartIds(db, chart);
  const guess = user
    ? getRow(db, `SELECT guessed_user_id FROM guess_author_guesses WHERE user_id = ? AND chart_id IN (${ids.map(() => "?").join(",")}) ORDER BY updated_at DESC LIMIT 1`, user.id, ...ids)
    : null;
  return {
    can_guess: canView && can(status, "author_guess"),
    candidates: canView ? authorCandidates(db, Number(chart.event_id)) : [],
    my_guess_user_id: guess?.guessed_user_id ?? null,
  };
}

/** Save the caller's guess for the whole submission, or clear it when `guessedUserId` is null. */
export function setAuthorGuess(db: Database, user: UserRow, chartId: number, guessedUserId: number | null): void {
  const chart = visibleChart(db, chartId);
  if (!GUESSABLE_TYPES.includes(String(chart.source_submission_type))) throw new ApiError(403, "场外投稿不参与作者竞猜");
  if (!can(getPhaseStatus(db), "author_guess")) throw new ApiError(409, "当前阶段不能竞猜作者");
  if (guessedUserId != null && !authorCandidates(db, Number(chart.event_id)).some((row) => row.user_id === guessedUserId)) {
    throw new ApiError(400, "目标账号不在可猜作者名单中");
  }
  const ids = groupChartIds(db, chart);
  transaction(db, () => {
    db.query(`DELETE FROM guess_author_guesses WHERE user_id = ? AND chart_id IN (${ids.map(() => "?").join(",")})`).run(user.id, ...ids);
    if (guessedUserId != null) {
      const now = utcNowSqlite();
      db.query("INSERT INTO guess_author_guesses (chart_id, user_id, guessed_user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(ids[0]!, user.id, guessedUserId, now, now);
    }
    recordSources(db, "guess.state", ["GuessAuthorGuess"]);
  });
}
