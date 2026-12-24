import type { Database } from "bun:sqlite";
import { ApiError } from "../../core/errors.ts";
import { formatNaiveJson } from "../../core/time.ts";
import { currentEventId } from "../../http/helpers.ts";

type ChartRow = Record<string, unknown>;
type UserSummary = { id: number; user_code: string; display_name: string; identity: string } | null;

function groupKey(chart: ChartRow): string {
  if (chart.source_submission_id != null) return `submission:${chart.source_submission_type}:${chart.source_submission_id}`;
  return `chart:${chart.id}`;
}

function accuracy(correct: number, counted: number): number | null {
  return counted ? Math.round((correct / counted) * 10000) / 100 : null;
}

function userSummary(user: Record<string, unknown> | undefined): UserSummary {
  if (!user) return null;
  return {
    id: Number(user.id),
    user_code: String(user.user_code),
    display_name: String(user.display_name),
    identity: String(user.identity),
  };
}

function loadUsers(db: Database, ids: Iterable<number>): Map<number, Record<string, unknown>> {
  const unique = [...new Set([...ids].filter((id) => Number.isFinite(id)))];
  const users = new Map<number, Record<string, unknown>>();
  for (const id of unique) {
    const row = db.query("SELECT * FROM users WHERE id = ?").get(id) as Record<string, unknown> | null;
    if (row) users.set(id, row);
  }
  return users;
}

function ownerByChart(db: Database, charts: ChartRow[]): Map<number, number> {
  const owners = new Map<number, number>();
  for (const chart of charts) {
    if (chart.source_submission_id == null || !["normal", "j"].includes(String(chart.source_submission_type))) continue;
    const submission = db.query("SELECT user_id FROM submissions WHERE id = ?").get(chart.source_submission_id as number) as { user_id: number } | null;
    if (submission) {
      owners.set(Number(chart.id), Number(submission.user_id));
      continue;
    }
    if (chart.source_submission_type === "j") {
      const legacy = db.query("SELECT user_id FROM j_track_submissions WHERE id = ?").get(chart.source_submission_id as number) as { user_id: number } | null;
      if (legacy) owners.set(Number(chart.id), Number(legacy.user_id));
    }
  }
  return owners;
}

function chartsForScope(db: Database, scope: string): ChartRow[] {
  if (scope !== "all" && scope !== "j") throw new ApiError(400, "scope 只能是 all 或 j");
  const eventId = currentEventId(db);
  const charts = db.query("SELECT * FROM guess_charts WHERE event_id = ? ORDER BY id ASC").all(eventId) as ChartRow[];
  return scope === "j" ? charts.filter((chart) => chart.lane === "j") : charts;
}

export function buildGuessStats(db: Database, scope: string, includeDetails = false) {
  const charts = chartsForScope(db, scope);
  const chartById = new Map(charts.map((chart) => [Number(chart.id), chart]));
  const groupByChartId = new Map<number, string>();
  for (const chart of charts) groupByChartId.set(Number(chart.id), groupKey(chart));
  const owners = ownerByChart(db, charts);
  const voteCounts = new Map<number, { love: number; funny: number }>();
  for (const chart of charts) {
    if (chart.source_submission_type === "exhibition") continue;
    const votes = db.query("SELECT user_id, vote_type FROM guess_votes WHERE chart_id = ?").all(chart.id as number) as Array<{ user_id: number; vote_type: string }>;
    const counts = { love: 0, funny: 0 };
    for (const vote of votes) {
      if (owners.get(Number(chart.id)) === Number(vote.user_id)) continue;
      if (vote.vote_type === "love" || vote.vote_type === "funny") counts[vote.vote_type] += 1;
    }
    voteCounts.set(Number(chart.id), counts);
  }
  const guesses = charts.length
    ? (db
        .query(
          `SELECT chart_id, user_id, guessed_user_id, updated_at FROM guess_author_guesses WHERE chart_id IN (${charts.map(() => "?").join(",")}) ORDER BY id ASC`,
        )
        .all(...charts.map((chart) => chart.id as number)) as Array<{ chart_id: number; user_id: number; guessed_user_id: number; updated_at: string }>)
    : [];
  const eventId = currentEventId(db);
  const candidateRows = db.query("SELECT * FROM guess_author_candidates WHERE event_id = ?").all(eventId) as Array<Record<string, unknown>>;
  const relevant = new Set<number>();
  for (const guess of guesses) {
    relevant.add(guess.user_id);
    relevant.add(guess.guessed_user_id);
  }
  for (const owner of owners.values()) relevant.add(owner);
  for (const row of candidateRows) relevant.add(Number(row.user_id));
  const users = loadUsers(db, relevant);
  const candidateDisplay = new Map<number, string>();
  for (const row of candidateRows) {
    const user = users.get(Number(row.user_id));
    candidateDisplay.set(Number(row.user_id), String(row.display_id ?? "").trim() || (user ? String(user.user_code) : String(row.user_id)));
  }

  const groupGuessCounts = new Map<string, number>();
  const groupGuesserCounts = new Map<string, Map<number, number>>();
  const groupCorrectByOwner = new Map<string, Map<number, number>>();
  const userAggregate = new Map<number, { guesses: number; counted: number; correct: number }>();
  const authorAggregate = new Map<number, { received_guesses: number; received_correct: number }>();
  const candidateCounts = new Map<number, number>();
  const details: Array<Record<string, unknown>> = [];
  let countedGuesses = 0;
  let correctGuesses = 0;

  const bump = (map: Map<string, Map<number, number>>, key: string, id: number) => {
    const inner = map.get(key) ?? new Map<number, number>();
    inner.set(id, (inner.get(id) ?? 0) + 1);
    map.set(key, inner);
  };

  for (const guess of guesses) {
    const group = groupByChartId.get(guess.chart_id);
    if (!group) continue;
    groupGuessCounts.set(group, (groupGuessCounts.get(group) ?? 0) + 1);
    bump(groupGuesserCounts, group, guess.user_id);
    if (guess.user_id !== guess.guessed_user_id) bump(groupCorrectByOwner, group, guess.guessed_user_id);
    const chart = chartById.get(guess.chart_id)!;
    const ownerId = owners.get(guess.chart_id);
    const isOwn = ownerId != null && ownerId === guess.user_id;
    const isCounted = ownerId != null && !isOwn;
    const isCorrect = Boolean(isCounted && guess.guessed_user_id === ownerId);
    const aggregate = userAggregate.get(guess.user_id) ?? { guesses: 0, counted: 0, correct: 0 };
    aggregate.guesses += 1;
    candidateCounts.set(guess.guessed_user_id, (candidateCounts.get(guess.guessed_user_id) ?? 0) + 1);
    if (isCounted) {
      countedGuesses += 1;
      aggregate.counted += 1;
      if (isCorrect) {
        correctGuesses += 1;
        aggregate.correct += 1;
      }
      if (["normal", "j"].includes(String(chart.source_submission_type)) && ownerId != null) {
        const author = authorAggregate.get(ownerId) ?? { received_guesses: 0, received_correct: 0 };
        author.received_guesses += 1;
        if (isCorrect) author.received_correct += 1;
        authorAggregate.set(ownerId, author);
      }
    }
    userAggregate.set(guess.user_id, aggregate);
    if (includeDetails) {
      details.push({
        chart_id: chart.id,
        title: chart.title,
        level: chart.level,
        lane: chart.lane,
        guesser: userSummary(users.get(guess.user_id)),
        guessed_user: userSummary(users.get(guess.guessed_user_id)),
        guessed_display_id: candidateDisplay.get(guess.guessed_user_id) ?? (users.get(guess.guessed_user_id) ? String(users.get(guess.guessed_user_id)!.user_code) : String(guess.guessed_user_id)),
        actual_author: ownerId ? userSummary(users.get(ownerId)) : null,
        is_own_chart: isOwn,
        is_counted: isCounted,
        is_correct: isCorrect,
        updated_at: formatNaiveJson(guess.updated_at == null ? null : String(guess.updated_at)),
      });
    }
  }

  const chartStats = charts.map((chart) => {
    const group = groupKey(chart);
    const ownerId = owners.get(Number(chart.id));
    const guessCount = groupGuessCounts.get(group) ?? 0;
    const countedCount = ownerId != null ? guessCount - (groupGuesserCounts.get(group)?.get(ownerId) ?? 0) : 0;
    const correctCount = ownerId != null ? (groupCorrectByOwner.get(group)?.get(ownerId) ?? 0) : 0;
    const votes = voteCounts.get(Number(chart.id)) ?? { love: 0, funny: 0 };
    return {
      chart_id: chart.id,
      title: chart.title,
      author: chart.author,
      level: chart.level,
      lane: chart.lane,
      views: chart.plays,
      love_votes: votes.love,
      funny_votes: votes.funny,
      total_votes: votes.love + votes.funny,
      guess_count: guessCount,
      counted_guesses: countedCount,
      correct_guesses: correctCount,
      accuracy: accuracy(correctCount, countedCount),
      actual_author: ownerId ? userSummary(users.get(ownerId)) : null,
    };
  });

  const userStats = [...userAggregate.entries()]
    .map(([userId, values]) => ({
      user: userSummary(users.get(userId)),
      ...values,
      accuracy: accuracy(values.correct, values.counted),
    }))
    .sort((a, b) => b.correct - a.correct || b.counted - a.counted || String(a.user?.user_code ?? "").localeCompare(String(b.user?.user_code ?? "")));

  const candidateStats = [...candidateCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([userId, count]) => ({
      user: userSummary(users.get(userId)),
      display_id: candidateDisplay.get(userId) ?? (users.get(userId) ? String(users.get(userId)!.user_code) : String(userId)),
      selected_count: count,
    }));

  const authorIds = [...new Set([...owners.entries()].filter(([chartId]) => ["normal", "j"].includes(String(chartById.get(chartId)?.source_submission_type))).map(([, ownerId]) => ownerId))].sort(
    (a, b) => a - b,
  );
  const authorStats = authorIds
    .map((userId) => {
      const values = authorAggregate.get(userId) ?? { received_guesses: 0, received_correct: 0 };
      return {
        user: userSummary(users.get(userId)),
        received_guesses: values.received_guesses,
        received_correct: values.received_correct,
        being_guessed_probability: accuracy(values.received_correct, values.received_guesses),
      };
    })
    .sort((a, b) => b.received_correct - a.received_correct || b.received_guesses - a.received_guesses || String(a.user?.user_code ?? "").localeCompare(String(b.user?.user_code ?? "")));

  const result: Record<string, unknown> = {
    scope,
    overview: {
      charts: charts.length,
      views: charts.reduce((sum, chart) => sum + Number(chart.plays ?? 0), 0),
      love_votes: [...voteCounts.values()].reduce((sum, counts) => sum + counts.love, 0),
      funny_votes: [...voteCounts.values()].reduce((sum, counts) => sum + counts.funny, 0),
      guess_records: guesses.length,
      counted_guesses: countedGuesses,
      correct_guesses: correctGuesses,
      accuracy: accuracy(correctGuesses, countedGuesses),
      users_guessing: userAggregate.size,
      users_guessed: candidateCounts.size,
    },
    chart_stats: chartStats,
    user_stats: userStats,
    candidate_stats: candidateStats,
    author_stats: authorStats,
  };
  if (includeDetails) result.guess_details = details;
  return result;
}

export function buildGuessDetails(db: Database, scope: string, limit: number, offset: number) {
  if (scope !== "all" && scope !== "j") throw new ApiError(400, "scope must be all or j");
  const charts = chartsForScope(db, scope);
  const chartIds = charts.map((chart) => Number(chart.id));
  const total = chartIds.length
    ? Number((db.query(`SELECT COUNT(*) AS n FROM guess_author_guesses WHERE chart_id IN (${chartIds.map(() => "?").join(",")})`).get(...chartIds) as { n: number }).n)
    : 0;
  const guesses = chartIds.length
    ? (db
        .query(`SELECT * FROM guess_author_guesses WHERE chart_id IN (${chartIds.map(() => "?").join(",")}) ORDER BY id ASC LIMIT ? OFFSET ?`)
        .all(...chartIds, limit, offset) as Array<Record<string, unknown>>)
    : [];
  const pageCharts = charts.filter((chart) => guesses.some((guess) => Number(guess.chart_id) === Number(chart.id)));
  const chartById = new Map(pageCharts.map((chart) => [Number(chart.id), chart]));
  const owners = ownerByChart(db, pageCharts);
  const userIds = new Set<number>();
  for (const guess of guesses) {
    userIds.add(Number(guess.user_id));
    userIds.add(Number(guess.guessed_user_id));
  }
  for (const owner of owners.values()) userIds.add(owner);
  const users = loadUsers(db, userIds);
  const candidateDisplay = new Map<number, string>();
  for (const row of db.query("SELECT * FROM guess_author_candidates WHERE event_id = ?").all(currentEventId(db)) as Array<Record<string, unknown>>) {
    candidateDisplay.set(Number(row.user_id), String(row.display_id ?? "").trim());
  }
  const items = guesses.map((guess) => {
    const chart = chartById.get(Number(guess.chart_id))!;
    const ownerId = owners.get(Number(chart.id));
    const isOwn = ownerId != null && ownerId === Number(guess.user_id);
    const isCounted = ownerId != null && !isOwn;
    return {
      chart_id: chart.id,
      title: chart.title,
      level: chart.level,
      lane: chart.lane,
      guesser: userSummary(users.get(Number(guess.user_id))),
      guessed_user: userSummary(users.get(Number(guess.guessed_user_id))),
      guessed_display_id:
        candidateDisplay.get(Number(guess.guessed_user_id)) ||
        (users.get(Number(guess.guessed_user_id)) ? String(users.get(Number(guess.guessed_user_id))!.user_code) : String(guess.guessed_user_id)),
      actual_author: ownerId ? userSummary(users.get(ownerId)) : null,
      is_own_chart: isOwn,
      is_counted: isCounted,
      is_correct: Boolean(isCounted && Number(guess.guessed_user_id) === ownerId),
      updated_at: formatNaiveJson(String(guess.updated_at)),
    };
  });
  return { items, total, limit, offset };
}
