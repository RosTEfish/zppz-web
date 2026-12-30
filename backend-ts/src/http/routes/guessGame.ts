import { Elysia, t } from "elysia";
import { getSettings } from "../../core/config.ts";
import { ApiError } from "../../core/errors.ts";
import { publicUserPayload, userPayload } from "../../core/roles.ts";
import { loadUserWithRoles, optionalUser, requireUser } from "../../core/session.ts";
import { formatNaiveJson, utcNowSqlite } from "../../core/time.ts";
import { getDb, getRow, transaction, type Row } from "../../db/client.ts";
import { ensureCoverThumbnail } from "../../modules/assets/sync.ts";
import { can, getPhaseStatus } from "../../modules/events/phasePolicy.ts";
import { authorGuessState, designerGuessOverview, saveAuthorCandidates, setAuthorGuess, visibleChart } from "../../modules/guessGame/service.ts";
import { buildGuessDetails, buildGuessStats } from "../../modules/guessGame/stats.ts";
import { deleteAdminCharts, importAdminArchive, rebuildEventCharts } from "../../modules/guessGame/sync.ts";
import { chartPreviewManifest, manifestPayload, preparePreviewManifest } from "../../modules/preview/service.ts";
import { recordSources } from "../../modules/realtime/outbox.ts";
import { MAX_BATCH_FILES, parseCsvIds, requireDownloadToken } from "../../modules/storage/downloads.ts";
import { requireRolesBeforeValidation, requireUserBeforeValidation } from "../authGuard.ts";
import { setDownloadConfirmationCookie } from "../cookies.ts";
import { currentEventId, fileResponse, requireRoles } from "../helpers.ts";
import { chartIdParam, requestOrigin } from "../params.ts";
import {
  chartCanPreview,
  chartVisible,
  guessBatchDownload,
  guessBatchMetadata,
  guessChartDownload,
  guessChartMetadata,
  loveBucket,
  serializeChart,
  serializePublicChart,
} from "../remaining.ts";
import { chartCoverFile } from "./support.ts";

function loveVoteQuota(db: ReturnType<typeof getDb>, userId: number) {
  const eventId = currentEventId(db);
  const settings = db.query("SELECT * FROM event_settings WHERE event_id = ?").get(eventId) as Record<string, number>;
  const rows = db
    .query(
      "SELECT guess_charts.level, guess_charts.love_vote_bucket_override FROM guess_votes JOIN guess_charts ON guess_charts.id = guess_votes.chart_id WHERE guess_charts.event_id = ? AND guess_votes.user_id = ? AND guess_votes.vote_type = 'love' AND guess_charts.source_submission_type != 'exhibition'",
    )
    .all(eventId, userId) as Array<{ level: string; love_vote_bucket_override: string | null }>;
  const quota = (bucket: ReturnType<typeof loveBucket>, limit: number) => {
    const used = rows.filter((row) => loveBucket(row.level, row.love_vote_bucket_override) === bucket).length;
    return { used, limit, remaining: Math.max(limit - used, 0) };
  };
  return {
    below_14: quota("below_14", Number(settings.true_love_vote_limit_below_14)),
    at_least_14: quota("at_least_14", Number(settings.true_love_vote_limit_at_least_14)),
  };
}

function saveAuthorGuess(request: Request, chartId: number, guessedUserId: number | null) {
  const db = getDb();
  setAuthorGuess(db, requireUser(db, request), chartId, guessedUserId);
  return { message: guessedUserId == null ? "已清除谱师猜测" : "已保存谱师猜测" };
}

function voteChart(request: Request, body: { chart_id: number; vote_type: string }, method: "POST" | "DELETE") {
  const db = getDb();
  const user = requireUser(db, request);
  if (!can(getPhaseStatus(db), "quality_vote")) throw new ApiError(409, "当前阶段不能投票");
  const chartId = body.chart_id;
  const voteType = body.vote_type;
  if (!["love", "funny"].includes(voteType)) throw new ApiError(400, "投票类型只能是 love 或 funny");
  const chart = visibleChart(db, chartId);
  if (chart.source_submission_type === "exhibition") throw new ApiError(403, "场外谱面不支持质量投票");
  transaction(db, () => {
    if (method === "POST") {
      const existing = db.query("SELECT id FROM guess_votes WHERE chart_id = ? AND user_id = ? AND vote_type = ?").get(chartId, user.id, voteType);
      if (!existing) {
        if (voteType === "love") {
          const bucket = loveBucket(String(chart.level), chart.love_vote_bucket_override);
          if (!loveVoteQuota(db, user.id)[bucket].remaining) throw new ApiError(400, `你的 ${bucket === "below_14" ? "<14 真爱票" : "≥14 真爱票"}额度已用完`);
        } else {
          const settings = db.query("SELECT * FROM event_settings WHERE event_id = ?").get(currentEventId(db)) as Record<string, number>;
          const used = (
            db
              .query(
                "SELECT COUNT(*) AS n FROM guess_votes JOIN guess_charts ON guess_charts.id = guess_votes.chart_id WHERE guess_charts.event_id = ? AND guess_votes.user_id = ? AND guess_votes.vote_type = 'funny' AND guess_charts.source_submission_type != 'exhibition'",
              )
              .get(currentEventId(db), user.id) as { n: number }
          ).n;
          if (used >= Number(settings.funny_vote_limit)) throw new ApiError(400, "你的 欢乐票额度已用完");
        }
        db.query("INSERT INTO guess_votes (chart_id, user_id, vote_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(chartId, user.id, voteType, utcNowSqlite(), utcNowSqlite());
      }
    } else {
      db.query("DELETE FROM guess_votes WHERE chart_id = ? AND user_id = ? AND vote_type = ?").run(chartId, user.id, voteType);
    }
    recordSources(db, "guess.state", ["GuessVote"]);
  });
  const myVotes = (db.query("SELECT vote_type FROM guess_votes WHERE chart_id = ? AND user_id = ?").all(chartId, user.id) as Array<{ vote_type: string }>).map((row) => row.vote_type);
  return { message: method === "POST" ? "已投票" : "已取消投票", my_votes: myVotes.sort(), vote_counts: { love: 0, funny: 0 }, love_vote_quota: loveVoteQuota(db, user.id) };
}

export function createGuessGameRoutes() {
  return new Elysia({ name: "guess-game-routes" })
    .get("/api/v1/guess-game/charts", ({ request, set }) => {
      const db = getDb();
      const user = optionalUser(db, request);
      const eventId = currentEventId(db);
      const publicOnly = !can(getPhaseStatus(db), "normal_submission_public");
      const rows = (db.query("SELECT * FROM guess_charts WHERE event_id = ? ORDER BY created_at DESC").all(eventId) as Array<Record<string, unknown>>).filter((row) =>
        chartVisible(row, publicOnly),
      );
      set.headers.vary = "Cookie";
      set.headers["cache-control"] = user ? "private, no-store" : "public, max-age=0, s-maxage=30, stale-while-revalidate=60";
      return rows.map((row) => serializePublicChart(db, row, user?.id ?? null));
    })
    .get(
      "/api/v1/guess-game/charts/download.zip",
      async ({ query, cookie }) => {
        const db = getDb();
        const ids = parseCsvIds(query.ids ?? null, { required: true, maxItems: MAX_BATCH_FILES, emptyDetail: "请至少选择一张谱面", limitDetail: `一次最多选择 ${MAX_BATCH_FILES} 张谱面` })!;
        const eventId = currentEventId(db);
        const publicOnly = !can(getPhaseStatus(db), "normal_submission_public");
        const charts = ids
          .map((id) => db.query("SELECT * FROM guess_charts WHERE id = ? AND event_id = ?").get(id, eventId) as Record<string, unknown> | null)
          .filter((row): row is Record<string, unknown> => Boolean(row && chartVisible(row, publicOnly)));
        const missing = ids.filter((id) => !charts.some((chart) => Number(chart.id) === id));
        const token = requireDownloadToken(query.download_token ?? null);
        const response = await guessBatchDownload(db, charts, missing);
        setDownloadConfirmationCookie(cookie, token);
        return response;
      },
      { query: t.Object({ ids: t.String(), download_token: t.Optional(t.String()) }) },
    )
    .get(
      "/api/v1/guess-game/charts/download-metadata",
      async ({ query }) => {
        const db = getDb();
        const ids = parseCsvIds(query.ids ?? null, { required: true, maxItems: MAX_BATCH_FILES, emptyDetail: "请至少选择一张谱面", limitDetail: `一次最多选择 ${MAX_BATCH_FILES} 张谱面` })!;
        const eventId = currentEventId(db);
        const publicOnly = !can(getPhaseStatus(db), "normal_submission_public");
        const charts = ids
          .map((id) => db.query("SELECT * FROM guess_charts WHERE id = ? AND event_id = ?").get(id, eventId) as Record<string, unknown> | null)
          .filter((row): row is Record<string, unknown> => Boolean(row && chartVisible(row, publicOnly)));
        const missing = ids.filter((id) => !charts.some((chart) => Number(chart.id) === id));
        return guessBatchMetadata(db, charts, missing, ids);
      },
      { query: t.Object({ ids: t.String() }) },
    )
    .get(
      "/api/v1/guess-game/charts/:chart_id/cover",
      ({ params }) => {
        const db = getDb();
        const file = chartCoverFile(visibleChart(db, params.chart_id));
        return fileResponse(file, { "cache-control": "public, max-age=31536000, immutable", "content-encoding": "identity" });
      },
      { params: chartIdParam },
    )
    .get(
      "/api/v1/guess-game/charts/:chart_id/cover-thumb",
      async ({ params }) => {
        const db = getDb();
        const file = chartCoverFile(visibleChart(db, params.chart_id));
        const thumb = await ensureCoverThumbnail(file);
        return fileResponse(thumb || file, { "cache-control": "public, max-age=31536000, immutable", "content-encoding": "identity" });
      },
      { params: chartIdParam },
    )
    .get(
      "/api/v1/guess-game/charts/:chart_id/download",
      async ({ params }) => {
        const db = getDb();
        const chart = db.query("SELECT * FROM guess_charts WHERE id = ? AND event_id = ?").get(Number(params.chart_id), currentEventId(db)) as Record<string, unknown> | null;
        if (!chart || !chartVisible(chart, !can(getPhaseStatus(db), "normal_submission_public"))) throw new ApiError(404, "谱面不存在");
        return guessChartDownload(db, chart);
      },
      { params: chartIdParam },
    )
    .get(
      "/api/v1/guess-game/charts/:chart_id/download-metadata",
      async ({ params }) => {
        const db = getDb();
        const chart = db.query("SELECT * FROM guess_charts WHERE id = ? AND event_id = ?").get(Number(params.chart_id), currentEventId(db)) as Record<string, unknown> | null;
        if (!chart || !chartVisible(chart, !can(getPhaseStatus(db), "normal_submission_public"))) throw new ApiError(404, "谱面不存在");
        return guessChartMetadata(db, chart);
      },
      { params: chartIdParam },
    )
    .get(
      "/api/v1/guess-game/charts/:chart_id/comments",
      ({ params }) => {
        const db = getDb();
        const chart = visibleChart(db, params.chart_id);
        const rows = db.query("SELECT * FROM guess_comments WHERE chart_id = ? ORDER BY created_at DESC, id DESC").all(Number(chart.id)) as Array<Record<string, unknown>>;
        return rows.map((row) => ({ id: row.id, content: row.content, user: publicUserPayload(loadUserWithRoles(db, Number(row.user_id))!), created_at: formatNaiveJson(String(row.created_at)) }));
      },
      { params: chartIdParam },
    )
    .post(
      "/api/v1/guess-game/charts/:chart_id/comments",
      ({ request, params, body }) => {
        const db = getDb();
        const user = requireUser(db, request);
        const chart = visibleChart(db, params.chart_id);
        const row = transaction(db, () => {
          const now = utcNowSqlite();
          const inserted = getRow(db, "INSERT INTO guess_comments (chart_id, user_id, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?) RETURNING *", chart.id, user.id, body.content, now, now)!;
          recordSources(db, "guess.state", ["GuessComment"]);
          return inserted;
        });
        return { id: row.id, content: row.content, user: publicUserPayload(user), created_at: formatNaiveJson(String(row.created_at)) };
      },
      { ...requireUserBeforeValidation(), params: chartIdParam, body: t.Object({ content: t.String({ minLength: 1, maxLength: 500 }) }) },
    )
    .get(
      "/api/v1/guess-game/charts/:chart_id/preview-manifest",
      async ({ request, params, set }) => {
        const db = getDb();
        const chart = getRow(db, "SELECT * FROM guess_charts WHERE id = ? AND event_id = ?", Number(params.chart_id), currentEventId(db));
        if (!chart || (!["j", "exhibition"].includes(String(chart.source_submission_type)) && !can(getPhaseStatus(db), "normal_submission_public"))) throw new ApiError(404, "谱面不存在");
        set.headers["cache-control"] = "private, no-store";
        return chartPreviewManifest(db, chart, requestOrigin(request));
      },
      { params: chartIdParam },
    )
    .get("/api/v1/guess-game/charts/:chart_id/designer-guess", ({ request, params }) => authorGuessState(getDb(), optionalUser(getDb(), request), params.chart_id), { params: chartIdParam })
    .put("/api/v1/guess-game/charts/:chart_id/designer-guess", ({ request, params, body }) => saveAuthorGuess(request, params.chart_id, body.guessed_user_id), {
      ...requireUserBeforeValidation(),
      params: chartIdParam,
      body: t.Object({ guessed_user_id: t.Integer() }),
    })
    .delete("/api/v1/guess-game/charts/:chart_id/designer-guess", ({ request, params }) => saveAuthorGuess(request, params.chart_id, null), { ...requireUserBeforeValidation(), params: chartIdParam })
    // `author-guess` is the legacy alias of `designer-guess`; keep it for
    // Python parity and existing clients while the frontend uses designer-guess.
    .get("/api/v1/guess-game/charts/:chart_id/author-guess", ({ request, params }) => authorGuessState(getDb(), optionalUser(getDb(), request), params.chart_id), { params: chartIdParam })
    .put("/api/v1/guess-game/charts/:chart_id/author-guess", ({ request, params, body }) => saveAuthorGuess(request, params.chart_id, body.guessed_user_id), {
      ...requireUserBeforeValidation(),
      params: chartIdParam,
      body: t.Object({ guessed_user_id: t.Integer() }),
    })
    .delete("/api/v1/guess-game/charts/:chart_id/author-guess", ({ request, params }) => saveAuthorGuess(request, params.chart_id, null), { ...requireUserBeforeValidation(), params: chartIdParam })
    .get(
      "/api/v1/guess-game/charts/:chart_id",
      ({ request, params, set }) => {
        const db = getDb();
        const user = optionalUser(db, request);
        const chart = db.query("SELECT * FROM guess_charts WHERE id = ? AND event_id = ?").get(Number(params.chart_id), currentEventId(db)) as Record<string, unknown> | null;
        if (!chart || !chartVisible(chart, !can(getPhaseStatus(db), "normal_submission_public"))) throw new ApiError(404, "谱面不存在");
        db.query("UPDATE guess_charts SET plays = plays + 1 WHERE id = ?").run(chart.id);
        const fresh = db.query("SELECT * FROM guess_charts WHERE id = ?").get(chart.id as number) as Record<string, unknown>;
        set.headers["cache-control"] = "private, no-store";
        return serializePublicChart(db, fresh, user?.id ?? null);
      },
      { params: chartIdParam },
    )
    .get("/api/v1/guess-game/vote-quota", ({ request }) => {
      const db = getDb();
      const user = requireUser(db, request);
      return loveVoteQuota(db, user.id);
    })
    .post(
      "/api/v1/guess-game/vote",
      ({ request, body }) => voteChart(request, body, "POST"),
      { ...requireUserBeforeValidation(), body: t.Object({ chart_id: t.Integer(), vote_type: t.String() }) },
    )
    .delete(
      "/api/v1/guess-game/vote",
      ({ request, body }) => voteChart(request, body, "DELETE"),
      { ...requireUserBeforeValidation(), body: t.Object({ chart_id: t.Integer(), vote_type: t.String() }) },
    )
    .get("/api/v1/guess-game/designer-guesses", ({ request }) => designerGuessOverview(getDb(), optionalUser(getDb(), request)))
    .get("/api/v1/admin/guess-game/charts", ({ request }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
      const rows = db.query("SELECT * FROM guess_charts WHERE event_id = ? ORDER BY created_at DESC").all(currentEventId(db)) as Array<Record<string, unknown>>;
      return rows.map((row) => ({ ...serializeChart(db, row, null, true), can_preview: chartCanPreview(db, row) }));
    })
    .post(
      "/api/v1/admin/guess-game/charts/import",
      async ({ request, body }) => {
        const db = getDb();
        const user = requireUser(db, request);
        requireRoles(user, ["admin", "pool_editor"]);
        const eventId = currentEventId(db);
        const archiveId = await importAdminArchive(db, eventId, user.id, body.file);
        const charts = db.query("SELECT * FROM guess_charts WHERE event_id = ? AND source_submission_type = 'admin' AND source_submission_id = ? ORDER BY source_level_slot").all(eventId, archiveId) as Row[];
        return {
          archive_id: archiveId,
          charts: charts.map((chart) => {
            const payload = serializeChart(db, chart, null, true);
            if (getSettings().previewEnabled) payload.can_preview = chartCanPreview(db, chart);
            return payload;
          }),
        };
      },
      { ...requireRolesBeforeValidation("admin", "pool_editor"), body: t.Object({ file: t.File() }) },
    )
    .post(
      "/api/v1/admin/guess-game/charts/batch-delete",
      async ({ request, body }) => {
        const db = getDb();
        requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
        const ids = Array.isArray(body.ids) ? [...new Set(body.ids.map(Number))] : [];
        const charts = ids.map((id) => db.query("SELECT * FROM guess_charts WHERE id = ? AND event_id = ?").get(id, currentEventId(db)) as Record<string, unknown> | null);
        const missing = ids.filter((id, index) => !charts[index]);
        if (missing.length) throw new ApiError(404, `谱面不存在：${missing.join(", ")}`);
        await deleteAdminCharts(db, charts.filter((chart): chart is Row => chart != null));
        return { deleted: ids.length, message: `已删除 ${ids.length} 张谱面` };
      },
      { ...requireRolesBeforeValidation("admin", "pool_editor"), body: t.Object({ ids: t.Array(t.Numeric(), { minItems: 1, maxItems: 500 }) }) },
    )
    .put(
      "/api/v1/admin/guess-game/charts/:chart_id",
      ({ request, params, body }) => {
        const db = getDb();
        requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
        const chart = db.query("SELECT * FROM guess_charts WHERE id = ? AND event_id = ?").get(Number(params.chart_id), currentEventId(db)) as Record<string, unknown> | null;
        if (!chart) throw new ApiError(404, "谱面不存在");
        transaction(db, () => {
          db.query(
            `UPDATE guess_charts SET title=?, author=?, designer=?, level=?, lane=?, guess_group_key=?, is_self_selected=?, love_vote_bucket_override=?, updated_at=? WHERE id=?`,
          ).run(
            body.title ?? chart.title,
            body.author ?? chart.author,
            body.designer ?? chart.designer,
            body.level ?? chart.level,
            body.lane ?? chart.lane,
            body.guess_group_key ?? chart.guess_group_key,
            body.is_self_selected === undefined ? chart.is_self_selected : body.is_self_selected ? 1 : 0,
            body.love_vote_bucket_override === undefined ? (chart.love_vote_bucket_override ?? null) : body.love_vote_bucket_override,
            utcNowSqlite(),
            chart.id,
          );
          recordSources(db, "guess.state", ["GuessChart"]);
        });
        const updated = db.query("SELECT * FROM guess_charts WHERE id = ?").get(chart.id as number) as Record<string, unknown>;
        return { ...serializeChart(db, updated, null, true), can_preview: chartCanPreview(db, updated) };
      },
      {
        ...requireRolesBeforeValidation("admin", "pool_editor"),
        params: chartIdParam,
        body: t.Object({
          title: t.Optional(t.String({ minLength: 1, maxLength: 200 })),
          author: t.Optional(t.String({ minLength: 1, maxLength: 100 })),
          designer: t.Optional(t.String({ maxLength: 200 })),
          level: t.Optional(t.String({ minLength: 1, maxLength: 20 })),
          lane: t.Optional(t.String()),
          guess_group_key: t.Optional(t.String()),
          is_self_selected: t.Optional(t.Boolean()),
          love_vote_bucket_override: t.Optional(t.Union([t.Literal("below_14"), t.Literal("at_least_14"), t.Null()])),
        }),
      },
    )
    .delete(
      "/api/v1/admin/guess-game/charts/:chart_id",
      async ({ request, params }) => {
        const db = getDb();
        requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
        const chart = getRow(db, "SELECT * FROM guess_charts WHERE id = ? AND event_id = ?", Number(params.chart_id), currentEventId(db));
        if (!chart) throw new ApiError(404, "谱面不存在");
        await deleteAdminCharts(db, [chart]);
        return { message: "谱面已删除" };
      },
      { ...requireRolesBeforeValidation("admin", "pool_editor"), params: chartIdParam },
    )
    .post("/api/v1/admin/guess-game/parse-submissions", async ({ request }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
      return await rebuildEventCharts(db, currentEventId(db));
    })
    .get("/api/v1/admin/guess-game/import-issues", ({ request }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
      const rows = db.query("SELECT * FROM import_issues WHERE event_id = ? ORDER BY created_at DESC").all(currentEventId(db)) as Array<Record<string, unknown>>;
      return rows.map((row) => ({ id: row.id, source_type: row.source_type, file_name: row.file_name, issue_type: row.issue_type, message: row.message, created_at: formatNaiveJson(String(row.created_at)) }));
    })
    .get("/api/v1/admin/guess-game/author-candidates", ({ request }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
      const eventId = currentEventId(db);
      const users = db.query("SELECT id FROM users WHERE identity = 'participant' AND is_active = 1 ORDER BY user_code ASC").all() as Array<{ id: number }>;
      const selected = new Map((db.query("SELECT * FROM guess_author_candidates WHERE event_id = ?").all(eventId) as Array<Record<string, unknown>>).map((row) => [Number(row.user_id), row]));
      return users.map((row) => {
        const user = loadUserWithRoles(db, row.id)!;
        const songCount = (db.query("SELECT COUNT(*) AS n FROM songs WHERE event_id = ? AND submitted_by_id = ?").get(eventId, row.id) as { n: number }).n;
        const current = selected.get(row.id);
        return { user: userPayload(user), song_count: songCount, selected: Boolean(current), display_id: String(current?.display_id ?? "").trim() || user.user_code };
      });
    })
    .put(
      "/api/v1/admin/guess-game/author-candidates",
      ({ request, body }) => {
        const db = getDb();
        requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
        const count = saveAuthorCandidates(db, body.rows);
        return { message: `已保存 ${count} 位谱师的展示 ID`, count };
      },
      { ...requireRolesBeforeValidation("admin", "pool_editor"), body: t.Object({ rows: t.Array(t.Object({ user_id: t.Integer(), display_id: t.Optional(t.String({ maxLength: 64 })) })) }) },
    )
    .get(
      "/api/v1/admin/guess-game/stats",
      ({ request, query }) => {
        const db = getDb();
        requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
        const details = query.include_details;
        const includeDetails = details === true || details === "true" || details === "1" || details === "yes" || details === "on";
        return buildGuessStats(db, query.scope ?? "all", includeDetails);
      },
      { ...requireRolesBeforeValidation("admin", "pool_editor"), query: t.Object({ scope: t.Optional(t.String()), include_details: t.Optional(t.Union([t.Boolean(), t.String()])) }) },
    )
    .get(
      "/api/v1/admin/guess-game/stats/details",
      ({ request, query }) => {
        const db = getDb();
        requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
        const limit = Number(query.limit ?? 50);
        const offset = Number(query.offset ?? 0);
        return buildGuessDetails(db, query.scope ?? "all", limit, offset);
      },
      { ...requireRolesBeforeValidation("admin", "pool_editor"), query: t.Object({ scope: t.Optional(t.String()), limit: t.Optional(t.Numeric({ minimum: 1, maximum: 100 })), offset: t.Optional(t.Numeric({ minimum: 0 })) }) },
    );
}
