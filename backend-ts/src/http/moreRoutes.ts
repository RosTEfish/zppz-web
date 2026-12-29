import { basename, resolve } from "node:path";
import { timingSafeEqual } from "node:crypto";
import { Elysia, t } from "elysia";
import { requireRolesBeforeValidation, requireUserBeforeValidation } from "./authGuard.ts";
import { ApiError } from "../core/errors.ts";
import { hasAdminAccess, hasRole } from "../core/roles.ts";
import { optionalUser, requireUser } from "../core/session.ts";
import { formatNaiveJson, utcNowSqlite } from "../core/time.ts";
import { getSettings } from "../core/config.ts";
import { getDb, getRow, transaction, type Row } from "../db/client.ts";
import { metricsText } from "../modules/observability/contestSignals.ts";
import { recordSources } from "../modules/realtime/outbox.ts";
import { enforceSongAllowed } from "../modules/banlist/service.ts";
import { enqueueResourceRebuild, listVisibleJobs, serializeProcessingJob } from "../modules/submissions/processing.ts";
import { backfillReadmeFlags, deleteSubmissions, eligibleSong, moveSubmissionTrack, normalizeTrack, requireParticipant, requireSubmissionPhase } from "../modules/submissions/support.ts";
import { cancelIntent, completeLegacyUpload, confirmIntent, createAdminIntent, intentStatus } from "../modules/submissions/uploads.ts";
import { deleteAdminCharts, importAdminArchive, rebuildEventCharts } from "../modules/guessGame/sync.ts";
import { decodeSongPoolCsv, parseSongPoolCsv, writeSongPoolCsv } from "../modules/songPool/csv.ts";
import { MAX_BATCH_FILES, parseCsvIds, requireDownloadToken } from "../modules/storage/downloads.ts";
import { setDownloadConfirmationCookie } from "./cookies.ts";
import { ensureCoverThumbnail } from "../modules/assets/sync.ts";
import { chartPreviewManifest, manifestPayload, preparePreviewManifest } from "../modules/preview/service.ts";
import { currentEventId, fileResponse, requireRoles, serializeSong, serializeSubmission } from "./helpers.ts";
import { adminBatchDownload, adminBatchMetadata, archiveBatchDownload, archiveBatchMetadata, archiveChartDownload, archiveChartMetadata, chartCanPreview, serializeChart, submissionDownload, submissionDownloadMetadata } from "./remaining.ts";
import { saveAuthorCandidates } from "../modules/guessGame/service.ts";
import { buildGuessDetails, buildGuessStats } from "../modules/guessGame/stats.ts";
import { userPayload } from "../core/roles.ts";
import { loadUserWithRoles } from "../core/session.ts";

const TRACK_VALUES = ["normal", "j", "exhibition"] as const;

function parseTracks(tracks: string | null | undefined, track: string | null | undefined): string[] | null {
  if (tracks != null) {
    const selected: string[] = [];
    for (const item of tracks.split(",")) {
      const value = item.trim().toLowerCase();
      if (!value) continue;
      if (!TRACK_VALUES.includes(value as (typeof TRACK_VALUES)[number])) throw new ApiError(422, "投稿类型必须为 normal、j 或 exhibition");
      if (!selected.includes(value)) selected.push(value);
    }
    if (!selected.length) throw new ApiError(422, "请至少选择一个赛道");
    return selected;
  }
  if (track) {
    const value = track.trim().toLowerCase();
    if (!TRACK_VALUES.includes(value as (typeof TRACK_VALUES)[number])) throw new ApiError(422, "投稿类型必须为 normal、j 或 exhibition");
    return [value];
  }
  return null;
}

function selectAdminDownloads(db: ReturnType<typeof getDb>, ids: string | null | undefined, tracks: string | null | undefined, track: string | null | undefined) {
  const selectedIds = parseCsvIds(ids ?? null, { required: false, maxItems: 500, emptyDetail: "请至少选择一份投稿", limitDetail: "一次最多下载 500 份投稿" });
  const selectedTracks = parseTracks(tracks, track);
  const eventId = currentEventId(db);
  let rows = db.query("SELECT * FROM submissions WHERE event_id = ? ORDER BY id ASC").all(eventId) as Array<Record<string, unknown>>;
  if (selectedIds) rows = rows.filter((row) => selectedIds.includes(Number(row.id)));
  if (selectedTracks) rows = rows.filter((row) => selectedTracks.includes(String(row.track)));
  if (!rows.length) throw new ApiError(404, "没有可下载的投稿");
  return { rows, selectedIds, selectedTracks };
}

function findHeader(headers: string[], names: string[], required = true): string | null {
  const normalized = new Map(headers.filter(Boolean).map((header) => [header.trim(), header]));
  for (const name of names) {
    const found = normalized.get(name);
    if (found) return found;
  }
  if (required) throw new ApiError(400, `CSV 缺少字段：${names[0]}`);
  return null;
}

function requestOrigin(request: Request): string {
  const url = new URL(request.url);
  return `${url.protocol}//${url.host}`;
}

const submissionIdParam = t.Object({ submission_id: t.Numeric() });
const songIdParam = t.Object({ song_id: t.Numeric() });
const chartIdParam = t.Object({ chart_id: t.Numeric() });
const intentParam = t.Object({ intent_id: t.String() });

export const moreRoutes = new Elysia({ name: "more-routes" })
  .get("/api/v1/submissions/j-track", ({ request }) => {
    const db = getDb();
    const user = requireUser(db, request);
    requireParticipant(user);
    const row = db.query("SELECT * FROM submissions WHERE event_id = ? AND user_id = ? AND track = 'j'").get(currentEventId(db), user.id) as Record<string, unknown> | null;
    return { submission: row ? serializeSubmission(db, row) : null };
  })
  .delete("/api/v1/submissions/j-track", async ({ request }) => {
    const db = getDb();
    const user = requireUser(db, request);
    requireParticipant(user);
    requireSubmissionPhase(db);
    const row = getRow(db, "SELECT * FROM submissions WHERE event_id = ? AND user_id = ? AND track = 'j'", currentEventId(db), user.id);
    if (!row) throw new ApiError(404, "J 赛道投稿不存在");
    await deleteSubmissions(db, [row]);
    return { message: "J 赛道投稿已删除" };
  })
  .patch(
    "/api/v1/submissions/:submission_id/track",
    ({ request, params, body }) => {
      const db = getDb();
      const user = requireUser(db, request);
      requireParticipant(user);
      requireSubmissionPhase(db);
      const eventId = currentEventId(db);
      const row = getRow(db, "SELECT * FROM submissions WHERE id = ? AND user_id = ? AND event_id = ?", Number(params.submission_id), user.id, eventId);
      if (!row || row.source_song_id == null) throw new ApiError(404, "投稿不存在");
      const { sourceKind } = eligibleSong(db, eventId, user.id, Number(row.source_song_id));
      return serializeSubmission(db, moveSubmissionTrack(db, row, normalizeTrack(body.track), sourceKind));
    },
    { ...requireUserBeforeValidation(), params: submissionIdParam, body: t.Object({ track: t.String() }) },
  )
  .get(
    "/api/v1/submissions/:submission_id/download-metadata",
    async ({ request, params }) => {
      const db = getDb();
      const user = requireUser(db, request);
      const row = db.query("SELECT * FROM submissions WHERE id = ? AND event_id = ?").get(Number(params.submission_id), currentEventId(db)) as Record<string, unknown> | null;
      if (!row || (Number(row.user_id) !== user.id && !hasAdminAccess(user) && !hasRole(user, "pool_editor"))) throw new ApiError(404, "投稿不存在");
      return submissionDownloadMetadata(row, `/api/v1/submissions/${row.id}/download`);
    },
    { ...requireUserBeforeValidation(), params: submissionIdParam },
  )
  .get(
    "/api/v1/admin/submissions",
    async ({ request, query }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
      const limit = Number(query.limit ?? 50);
      const offset = Number(query.offset ?? 0);
      const eventId = currentEventId(db);
      const tracks = parseTracks(query.tracks, query.track) ?? [];
      const trackFilter = tracks.length ? ` AND track IN (${tracks.map(() => "?").join(",")})` : "";
      const total = Number(getRow(db, `SELECT COUNT(*) AS n FROM submissions WHERE event_id = ?${trackFilter}`, eventId, ...tracks)!.n);
      const rows = db.query(`SELECT * FROM submissions WHERE event_id = ?${trackFilter} ORDER BY created_at DESC LIMIT ? OFFSET ?`).all(eventId, ...tracks, limit, offset) as Row[];
      await backfillReadmeFlags(db, rows);
      return { items: rows.map((row) => serializeSubmission(db, row, true)), total, limit, offset };
    },
    { ...requireRolesBeforeValidation("admin", "pool_editor"), query: t.Object({ limit: t.Optional(t.Numeric({ minimum: 1, maximum: 100 })), offset: t.Optional(t.Numeric({ minimum: 0 })), tracks: t.Optional(t.String()), track: t.Optional(t.String()) }) },
  )
  .post(
    "/api/v1/admin/submissions/:submission_id/upload-intents",
    ({ request, params, body }) => {
      const db = getDb();
      const admin = requireUser(db, request);
      requireRoles(admin, ["admin", "pool_editor"]);
      return createAdminIntent(db, admin, Number(params.submission_id), body);
    },
    {
      ...requireRolesBeforeValidation("admin", "pool_editor"),
      params: submissionIdParam,
      body: t.Object({
        track: t.Optional(t.Union([t.String(), t.Null()])),
        file_name: t.String({ minLength: 1, maxLength: 255 }),
        file_size: t.Integer({ exclusiveMinimum: 0 }),
        content_type: t.String({ minLength: 1, maxLength: 100 }),
      }),
    },
  )
  .post(
    "/api/v1/admin/submissions/upload-intents/:intent_id/complete",
    ({ request, params }) => {
      const db = getDb();
      const admin = requireUser(db, request);
      requireRoles(admin, ["admin", "pool_editor"]);
      return confirmIntent(db, admin, params.intent_id, true);
    },
    { ...requireRolesBeforeValidation("admin", "pool_editor"), params: intentParam },
  )
  .get(
    "/api/v1/admin/submissions/upload-intents/:intent_id/status",
    ({ request, params }) => {
      const db = getDb();
      const admin = requireUser(db, request);
      requireRoles(admin, ["admin", "pool_editor"]);
      return intentStatus(db, admin, params.intent_id, true);
    },
    { ...requireRolesBeforeValidation("admin", "pool_editor"), params: intentParam },
  )
  .delete(
    "/api/v1/admin/submissions/upload-intents/:intent_id",
    async ({ request, params, set }) => {
      const db = getDb();
      const admin = requireUser(db, request);
      requireRoles(admin, ["admin", "pool_editor"]);
      await cancelIntent(db, admin, params.intent_id, true);
      set.status = 204;
    },
    { ...requireRolesBeforeValidation("admin", "pool_editor"), params: intentParam },
  )
  .get("/api/v1/admin/submissions/processing-jobs", ({ request }) => {
    const db = getDb();
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    return listVisibleJobs(db, currentEventId(db)).map((job) => serializeProcessingJob(db, job, true));
  })
  .post(
    "/api/v1/admin/submissions/:submission_id/preview/rebuild",
    async ({ request, params, set }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin"]);
      const row = db.query("SELECT * FROM submissions WHERE id = ? AND event_id = ?").get(Number(params.submission_id), currentEventId(db)) as Record<string, unknown> | null;
      if (!row) throw new ApiError(404, "投稿不存在");
      const bundle = preparePreviewManifest(db, {
        eventId: currentEventId(db),
        sourceType: "submission",
        sourceId: Number(row.id),
        sourceStoragePath: String(row.storage_path),
        force: true,
      });
      set.headers["cache-control"] = "private, no-store";
      return manifestPayload(db, bundle, requestOrigin(request));
    },
    { ...requireRolesBeforeValidation("admin"), params: submissionIdParam },
  )
  .post(
    "/api/v1/admin/submissions/:submission_id/resources/rebuild",
    ({ request, params }) => {
      const db = getDb();
      const user = requireUser(db, request);
      requireRoles(user, ["admin", "pool_editor"]);
      const row = db.query("SELECT * FROM submissions WHERE id = ? AND event_id = ?").get(Number(params.submission_id), currentEventId(db)) as Record<string, unknown> | null;
      if (!row) throw new ApiError(404, "投稿不存在");
      const bundle = getRow(db, "SELECT status, video_status FROM preview_bundles WHERE event_id = ? AND source_type = 'submission' AND source_id = ?", row.event_id, row.id);
      const canRebuild = row.public_package_status === "failed" || !bundle || ["failed", "unsupported"].includes(String(bundle.status)) || bundle.video_status === "failed";
      if (!canRebuild) throw new ApiError(409, "当前投稿资源没有需要重建的失败项");
      return serializeProcessingJob(db, enqueueResourceRebuild(db, row, user.id), true);
    },
    { ...requireRolesBeforeValidation("admin", "pool_editor"), params: submissionIdParam },
  )
  .post(
    "/api/v1/admin/submissions/batch-delete",
    async ({ request, body }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
      const ids = Array.isArray(body.ids) ? [...new Set(body.ids.map(Number))] : [];
      const rows = ids.map((id) => db.query("SELECT * FROM submissions WHERE id = ? AND event_id = ?").get(id, currentEventId(db)) as Record<string, unknown> | null);
      const missing = ids.filter((id, index) => !rows[index]);
      if (missing.length) throw new ApiError(404, `投稿不存在：${missing.join(", ")}`);
      await deleteSubmissions(db, rows.filter((row): row is Row => row != null));
      return { deleted: ids.length, message: `已删除 ${ids.length} 份投稿` };
    },
    { ...requireRolesBeforeValidation("admin", "pool_editor"), body: t.Object({ ids: t.Array(t.Numeric(), { minItems: 1, maxItems: 500 }) }) },
  )
  .post(
    "/api/v1/admin/submissions/:submission_id/replace",
    async ({ request, params, body }) => {
      const db = getDb();
      const admin = requireUser(db, request);
      requireRoles(admin, ["admin", "pool_editor"]);
      const eventId = currentEventId(db);
      const row = db.query("SELECT * FROM submissions WHERE id = ? AND event_id = ?").get(Number(params.submission_id), eventId) as Record<string, unknown> | null;
      if (!row) throw new ApiError(404, "投稿不存在");
      const nextTrack = normalizeTrack(body.track, String(row.track));
      if (row.source_song_id == null && nextTrack !== "exhibition") throw new ApiError(422, "独立场外投稿不能改为普通或 J 投稿");
      const updated = await completeLegacyUpload(db, {
        eventId,
        userId: admin.id,
        songId: row.source_song_id == null ? null : Number(row.source_song_id),
        submissionId: Number(row.id),
        track: nextTrack,
        file: body.file,
        acknowledgeBanWarning: true,
        isAdmin: true,
      });
      return serializeSubmission(db, updated, true);
    },
    {
      ...requireRolesBeforeValidation("admin", "pool_editor"),
      params: submissionIdParam,
      body: t.Object({
        file: t.File(),
        track: t.Optional(t.String()),
      }),
    },
  )
  .delete(
    "/api/v1/admin/submissions/:submission_id",
    async ({ request, params }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
      const row = db.query("SELECT * FROM submissions WHERE id = ? AND event_id = ?").get(Number(params.submission_id), currentEventId(db)) as Record<string, unknown> | null;
      if (!row) throw new ApiError(404, "投稿不存在");
      await deleteSubmissions(db, [row]);
      return { message: "投稿已删除" };
    },
    { ...requireRolesBeforeValidation("admin", "pool_editor"), params: submissionIdParam },
  )
  .get(
    "/api/v1/admin/submissions/download.zip",
    async ({ request, query, cookie }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
      const selected = selectAdminDownloads(db, query.ids, query.tracks, query.track);
      const token = requireDownloadToken(query.download_token ?? null);
      const response = await adminBatchDownload(db, selected.rows);
      setDownloadConfirmationCookie(cookie, token);
      return response;
    },
    { ...requireRolesBeforeValidation("admin", "pool_editor"), query: t.Object({ ids: t.Optional(t.String()), tracks: t.Optional(t.String()), track: t.Optional(t.String()), download_token: t.Optional(t.String()) }) },
  )
  .get(
    "/api/v1/admin/submissions/download-metadata",
    async ({ request, query }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
      const selected = selectAdminDownloads(db, query.ids, query.tracks, query.track);
      const params = new URLSearchParams();
      if (selected.selectedIds) params.set("ids", selected.selectedIds.join(","));
      if (selected.selectedTracks) params.set("tracks", selected.selectedTracks.join(","));
      const queryText = params.toString();
      return adminBatchMetadata(db, selected.rows, `/api/v1/admin/submissions/download.zip${queryText ? `?${queryText}` : ""}`);
    },
    { ...requireRolesBeforeValidation("admin", "pool_editor"), query: t.Object({ ids: t.Optional(t.String()), tracks: t.Optional(t.String()), track: t.Optional(t.String()) }) },
  )
  .get(
    "/api/v1/admin/submissions/:submission_id/download",
    async ({ request, params }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
      const row = db.query("SELECT * FROM submissions WHERE id = ? AND event_id = ?").get(Number(params.submission_id), currentEventId(db)) as Record<string, unknown> | null;
      if (!row) throw new ApiError(404, "投稿不存在");
      return submissionDownload(row);
    },
    { ...requireRolesBeforeValidation("admin", "pool_editor"), params: submissionIdParam },
  )
  .get(
    "/api/v1/admin/submissions/:submission_id/download-metadata",
    async ({ request, params }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
      const row = db.query("SELECT * FROM submissions WHERE id = ? AND event_id = ?").get(Number(params.submission_id), currentEventId(db)) as Record<string, unknown> | null;
      if (!row) throw new ApiError(404, "投稿不存在");
      return submissionDownloadMetadata(row, `/api/v1/admin/submissions/${row.id}/download`);
    },
    { ...requireRolesBeforeValidation("admin", "pool_editor"), params: submissionIdParam },
  )
  .get(
    "/api/v1/guess-archive/charts/download.zip",
    async ({ query, cookie }) => {
      const db = getDb();
      const ids = parseCsvIds(query.ids ?? null, { required: true, maxItems: MAX_BATCH_FILES, emptyDetail: "请至少选择一张谱面", limitDetail: `一次最多选择 ${MAX_BATCH_FILES} 张谱面` })!;
      const charts = ids
        .map((id) => db.query("SELECT guess_charts.* FROM guess_charts JOIN events ON events.id = guess_charts.event_id WHERE guess_charts.id = ? AND events.is_current = 0").get(id) as Record<string, unknown> | null)
        .filter((row): row is Record<string, unknown> => Boolean(row));
      const token = requireDownloadToken(query.download_token ?? null);
      const response = await archiveBatchDownload(db, charts, ids.filter((id) => !charts.some((chart) => Number(chart.id) === id)));
      setDownloadConfirmationCookie(cookie, token);
      return response;
    },
    { query: t.Object({ ids: t.String(), download_token: t.Optional(t.String()) }) },
  )
  .get(
    "/api/v1/guess-archive/charts/download-metadata",
    async ({ query }) => {
      const db = getDb();
      const ids = parseCsvIds(query.ids ?? null, { required: true, maxItems: MAX_BATCH_FILES, emptyDetail: "请至少选择一张谱面", limitDetail: `一次最多选择 ${MAX_BATCH_FILES} 张谱面` })!;
      const charts = ids
        .map((id) => db.query("SELECT guess_charts.* FROM guess_charts JOIN events ON events.id = guess_charts.event_id WHERE guess_charts.id = ? AND events.is_current = 0").get(id) as Record<string, unknown> | null)
        .filter((row): row is Record<string, unknown> => Boolean(row));
      return archiveBatchMetadata(db, charts, ids.filter((id) => !charts.some((chart) => Number(chart.id) === id)), ids);
    },
    { query: t.Object({ ids: t.String() }) },
  )
  .get(
    "/api/v1/guess-archive/charts/:chart_id/cover-thumb",
    async ({ params }) => {
      const db = getDb();
      const chart = db.query("SELECT * FROM guess_charts WHERE id = ?").get(Number(params.chart_id)) as Record<string, unknown> | null;
      if (!chart?.cover_path) throw new ApiError(404, "谱面封面不存在");
      const file = resolve(getSettings().assetsDir, "guess-covers", basename(String(chart.cover_path)));
      const thumb = await ensureCoverThumbnail(file);
      return fileResponse(thumb || file, { "cache-control": "public, max-age=31536000, immutable" });
    },
    { params: chartIdParam },
  )
  .get(
    "/api/v1/guess-archive/charts/:chart_id/download",
    async ({ params }) => {
      const db = getDb();
      const chart = db.query("SELECT guess_charts.* FROM guess_charts JOIN events ON events.id = guess_charts.event_id WHERE guess_charts.id = ? AND events.is_current = 0").get(Number(params.chart_id)) as Record<string, unknown> | null;
      if (!chart) throw new ApiError(404, "谱面不存在");
      return archiveChartDownload(db, chart);
    },
    { params: chartIdParam },
  )
  .get(
    "/api/v1/guess-archive/charts/:chart_id/download-metadata",
    async ({ params }) => {
      const db = getDb();
      const chart = db.query("SELECT guess_charts.* FROM guess_charts JOIN events ON events.id = guess_charts.event_id WHERE guess_charts.id = ? AND events.is_current = 0").get(Number(params.chart_id)) as Record<string, unknown> | null;
      if (!chart) throw new ApiError(404, "谱面不存在");
      return archiveChartMetadata(db, chart);
    },
    { params: chartIdParam },
  )
  .get(
    "/api/v1/guess-archive/charts/:chart_id/preview-manifest",
    async ({ request, params, set }) => {
      const db = getDb();
      const chart = db.query("SELECT guess_charts.* FROM guess_charts JOIN events ON events.id = guess_charts.event_id WHERE guess_charts.id = ? AND events.is_current = 0").get(Number(params.chart_id)) as Record<string, unknown> | null;
      if (!chart) throw new ApiError(404, "谱面不存在");
      set.headers["cache-control"] = "private, no-store";
      return chartPreviewManifest(db, chart, requestOrigin(request));
    },
    { params: chartIdParam },
  )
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
        db.query("UPDATE guess_charts SET title=?, author=?, designer=?, level=?, updated_at=? WHERE id=?").run(
          String(body.title ?? chart.title),
          String(body.author ?? chart.author),
          String(body.designer ?? chart.designer),
          String(body.level ?? chart.level),
          utcNowSqlite(),
          chart.id,
        );
        recordSources(db, "guess.state", ["GuessChart"]);
      });
      const updated = db.query("SELECT * FROM guess_charts WHERE id = ?").get(chart.id as number) as Record<string, unknown>;
      return { ...serializeChart(db, updated, null, true), can_preview: chartCanPreview(db, updated) };
    },
    { ...requireRolesBeforeValidation("admin", "pool_editor"), params: chartIdParam, body: t.Object({ title: t.Optional(t.String()), author: t.Optional(t.String()), designer: t.Optional(t.String()), level: t.Optional(t.String()) }) },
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
  )
  .post(
    "/api/v1/admin/song-pool/batch-delete",
    ({ request, body }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
      const ids = Array.isArray(body.ids) ? [...new Set(body.ids.map(Number))] : [];
      const songs = ids.map((id) => db.query("SELECT * FROM songs WHERE id = ? AND event_id = ?").get(id, currentEventId(db)) as Record<string, unknown> | null);
      const missing = ids.filter((id, index) => !songs[index]);
      if (missing.length) throw new ApiError(404, `曲目不存在：${missing.join(", ")}`);
      transaction(db, () => {
        const linked = ids.filter((id) => db.query("SELECT id FROM submissions WHERE source_song_id = ?").get(id));
        if (linked.length) throw new ApiError(409, "以下曲目已有投稿，整批未删除");
        for (const id of ids) db.query("DELETE FROM songs WHERE id = ?").run(id);
      });
      return { deleted: ids.length, message: `已删除 ${ids.length} 首曲目` };
    },
    { ...requireRolesBeforeValidation("admin", "pool_editor"), body: t.Object({ ids: t.Array(t.Numeric(), { minItems: 1, maxItems: 500 }) }) },
  )
  .put(
    "/api/v1/admin/song-pool/:song_id",
    ({ request, params, body }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
      const song = db.query("SELECT * FROM songs WHERE id = ? AND event_id = ?").get(Number(params.song_id), currentEventId(db)) as Record<string, unknown> | null;
      if (!song) throw new ApiError(404, "曲目不存在");
      const songName = body.song_name.trim();
      const artist = body.artist.trim();
      enforceSongAllowed(db, songName, artist, Boolean(body.acknowledge_ban_warning));
      db.query("UPDATE songs SET song_name=?, artist=?, song_type=?, remark=?, updated_at=? WHERE id=?").run(songName, artist, String(body.song_type ?? "A").toUpperCase(), String(body.remark ?? ""), utcNowSqlite(), song.id);
      return serializeSong(db, db.query("SELECT * FROM songs WHERE id = ?").get(song.id as number) as Record<string, unknown>, true);
    },
    { ...requireRolesBeforeValidation("admin", "pool_editor"), params: songIdParam, body: t.Object({ song_name: t.String({ minLength: 1, maxLength: 200 }), artist: t.String({ minLength: 1, maxLength: 100 }), song_type: t.Optional(t.String({ minLength: 1, maxLength: 1 })), remark: t.Optional(t.String({ maxLength: 500 })), acknowledge_ban_warning: t.Optional(t.Boolean()) }) },
  )
  .delete(
    "/api/v1/admin/song-pool/:song_id",
    ({ request, params }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
      const song = db.query("SELECT * FROM songs WHERE id = ? AND event_id = ?").get(Number(params.song_id), currentEventId(db)) as Record<string, unknown> | null;
      if (!song) throw new ApiError(404, "曲目不存在");
      transaction(db, () => {
        if (db.query("SELECT id FROM submissions WHERE source_song_id = ?").get(song.id)) throw new ApiError(409, "该曲目已有投稿，不能删除");
        db.query("DELETE FROM songs WHERE id = ?").run(song.id);
      });
      return { message: "曲目已删除" };
    },
    { ...requireRolesBeforeValidation("admin", "pool_editor"), params: songIdParam },
  )
  .get("/api/v1/admin/song-pool/export.csv", async ({ request }) => {
    const db = getDb();
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    const songs = db.query("SELECT * FROM songs WHERE event_id = ? ORDER BY id").all(currentEventId(db)) as Array<Record<string, unknown>>;
    const payload = await writeSongPoolCsv([
      ["曲目ID", "曲名", "曲师", "备注", "分类(A=Pop+术力口,B=通常意义音游核,C=小众宝藏乐曲)"],
      ...songs.map((song) => [song.id as number, String(song.song_name ?? ""), String(song.artist ?? ""), String(song.remark ?? ""), String(song.song_type ?? "")]),
    ]);
    return new Response(payload, { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": "attachment; filename=song-pool.csv" } });
  })
  .post(
    "/api/v1/admin/song-pool/import.csv",
    async ({ request, body }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
      const parsed = await parseSongPoolCsv(decodeSongPoolCsv(Buffer.from(await body.file.arrayBuffer())));
      if (!parsed.headers.length) throw new ApiError(400, "CSV 缺少表头");
      if (!parsed.rows.length) throw new ApiError(400, "CSV 中没有曲目数据");
      const idHeader = findHeader(parsed.headers, ["曲目ID", "id", "ID"])!;
      const nameHeader = findHeader(parsed.headers, ["曲名", "song_name", "songName"])!;
      const artistHeader = findHeader(parsed.headers, ["曲师", "artist"])!;
      const remarkHeader = findHeader(parsed.headers, ["备注", "remark"], false);
      const typeHeader = findHeader(parsed.headers, ["分类(A=Pop+术力口,B=通常意义音游核,C=小众宝藏乐曲)", "分类", "song_type", "songType", "type"], false);
      const parsedRows: Array<{ songId: number; name: string; artist: string; remark: string; songType: string | null }> = [];
      const seenIds = new Set<number>();
      for (const [index, row] of parsed.rows.entries()) {
        const songId = Number((row[idHeader] ?? "").trim());
        if (!Number.isInteger(songId)) throw new ApiError(400, `第 ${index + 2} 行曲目ID无效`);
        if (seenIds.has(songId)) throw new ApiError(400, `第 ${index + 2} 行曲目ID重复：${songId}`);
        seenIds.add(songId);
        const name = (row[nameHeader] ?? "").trim();
        const artist = (row[artistHeader] ?? "").trim();
        if (!name || !artist) throw new ApiError(400, `第 ${index + 2} 行曲名和曲师不能为空`);
        const remark = remarkHeader ? (row[remarkHeader] ?? "").trim() : "";
        const songType = typeHeader ? (row[typeHeader] ?? "").trim().toUpperCase() : null;
        if (songType != null && !["A", "B", "C"].includes(songType)) throw new ApiError(400, `第 ${index + 2} 行分类必须为 A、B 或 C`);
        parsedRows.push({ songId, name, artist, remark, songType });
      }
      const eventId = currentEventId(db);
      const songs = new Map(
        (db.query(`SELECT * FROM songs WHERE event_id = ? AND id IN (${[...seenIds].map(() => "?").join(",")})`).all(eventId, ...seenIds) as Array<Record<string, unknown>>).map((song) => [
          Number(song.id),
          song,
        ]),
      );
      const missing = [...seenIds].filter((id) => !songs.has(id)).sort((a, b) => a - b);
      if (missing.length) throw new ApiError(400, `当前曲池不存在以下曲目ID：${missing.slice(0, 10).join("、")}`);
      transaction(db, () => {
        for (const row of parsedRows) {
          const song = songs.get(row.songId)!;
          db.query("UPDATE songs SET song_name=?, artist=?, remark=?, song_type=?, updated_at=? WHERE id=?").run(
            row.name,
            row.artist,
            remarkHeader ? row.remark : song.remark,
            row.songType ?? song.song_type,
            utcNowSqlite(),
            row.songId,
          );
        }
      });
      return { updated: parsedRows.length, message: `已更新 ${parsedRows.length} 首曲目` };
    },
    { ...requireRolesBeforeValidation("admin", "pool_editor"), body: t.Object({ file: t.File() }) },
  )
  .get("/api/v1/admin/metrics", ({ request }) => {
    const db = getDb();
    const token = getSettings().metricsToken;
    const presented = (request.headers.get("authorization") ?? "").toLowerCase().startsWith("bearer ") ? (request.headers.get("authorization") ?? "").slice(7).trim() : "";
    if (!(token && presented && presented.length === token.length && timingSafeEqual(Buffer.from(presented), Buffer.from(token)))) {
      const user = optionalUser(db, request);
      if (!user) throw new ApiError(401, "请先登录");
      if (!hasAdminAccess(user)) throw new ApiError(403, "没有权限执行此操作");
    }
    return new Response(metricsText(db), { headers: { "content-type": "text/plain; version=0.0.4; charset=utf-8", "cache-control": "no-store" } });
  });
