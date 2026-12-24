import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { timingSafeEqual } from "node:crypto";
import { Elysia, t } from "elysia";
import { ApiError } from "../core/errors.ts";
import { hasAdminAccess, hasRole } from "../core/roles.ts";
import { optionalUser, requireUser } from "../core/session.ts";
import { formatNaiveJson, utcNowSqlite } from "../core/time.ts";
import { getSettings } from "../core/config.ts";
import { getDb } from "../db/client.ts";
import { can, getPhaseStatus } from "../modules/events/phasePolicy.ts";
import { recordSources } from "../modules/realtime/outbox.ts";
import { enforceSongAllowed } from "../modules/banlist/service.ts";
import { enqueueUploadJob, rebuildEventCharts, serializeProcessingJob, syncParsedSource } from "../modules/submissions/processing.ts";
import { completeLegacyUpload } from "../modules/submissions/legacyUpload.ts";
import { decodeSongPoolCsv, parseSongPoolCsv, writeSongPoolCsv } from "../modules/songPool/csv.ts";
import { getObjectStore } from "../modules/storage/objectStorage.ts";
import { fileDownloadResponse, parseCsvIds, requireDownloadToken } from "../modules/storage/downloads.ts";
import { setDownloadConfirmationCookie } from "./cookies.ts";
import { ensureCoverThumbnail } from "../modules/assets/sync.ts";
import { manifestPayload, preparePreviewManifest } from "../modules/preview/service.ts";
import { enqueueChartStorageDeletion, isExtractedStorage, loadManifest, materializedMembers, memberCompressStored, storePreparedChart, zipDownloadName } from "../modules/storage/chartStorage.ts";
import { ArchiveParseError, prepareArchive } from "../modules/guessGame/importer.ts";
import { currentEventId, fileResponse, requireRoles, serializeSong, serializeSubmission } from "./helpers.ts";
import { adminBatchDownload, adminBatchMetadata, archiveBatchDownload, archiveBatchMetadata, archiveChartDownload, archiveChartMetadata, serializeChart, submissionDownloadMetadata } from "./remaining.ts";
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

function requireParticipant(user: { identity: string }) {
  if (user.identity !== "participant") throw new ApiError(403, "仅参赛者可以上传投稿");
}

function normalizeTrack(track: unknown, fallback = "normal"): string {
  const value = String(track ?? fallback).trim().toLowerCase();
  if (!["normal", "j", "exhibition"].includes(value)) throw new ApiError(422, "投稿类型必须为 normal、j 或 exhibition");
  return value;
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

async function downloadSubmission(row: Record<string, unknown>) {
  if (isExtractedStorage(String(row.storage_path))) {
    const manifest = await loadManifest(String(row.storage_path));
    const materialized = await materializedMembers(manifest);
    const entries = Object.entries(materialized.files).map(([name, path]) => ({ name, data: readFileSync(path), stored: memberCompressStored(name) }));
    materialized.cleanup();
    const { buildZip, zipResponse } = await import("./zipHelpers.ts");
    return zipResponse(await buildZip(entries), zipDownloadName(String(row.file_name)), "file");
  }
  return fileDownloadResponse(getObjectStore().pathFor(String(row.storage_path)), String(row.file_name));
}

function metricsText(db: ReturnType<typeof getDb>): string {
  const jobs = { queued: 0, processing: 0, failed: 0 };
  for (const row of db.query("SELECT status, COUNT(*) AS n FROM submission_processing_jobs WHERE superseded_at IS NULL GROUP BY status").all() as Array<{ status: string; n: number }>) {
    if (row.status in jobs) jobs[row.status as keyof typeof jobs] = row.n;
  }
  const deliveries = { pending: 0, retrying: 0, delivering: 0, failed: 0 };
  for (const row of db.query("SELECT status, COUNT(*) AS n FROM webhook_deliveries GROUP BY status").all() as Array<{ status: string; n: number }>) {
    if (row.status in deliveries) deliveries[row.status as keyof typeof deliveries] = row.n;
  }
  const failing = (db.query("SELECT COUNT(*) AS n FROM webhook_endpoints WHERE status = 'failing'").get() as { n: number }).n;
  const stage = getPhaseStatus(db).active_phase || "none";
  return [
    "# HELP zppz_submission_jobs Submission processing jobs still needing attention.",
    "# TYPE zppz_submission_jobs gauge",
    `zppz_submission_jobs{status="queued"} ${jobs.queued}`,
    `zppz_submission_jobs{status="processing"} ${jobs.processing}`,
    `zppz_submission_jobs{status="failed"} ${jobs.failed}`,
    "# HELP zppz_webhook_deliveries Webhook delivery backlog and terminal failures.",
    "# TYPE zppz_webhook_deliveries gauge",
    `zppz_webhook_deliveries{status="pending"} ${deliveries.pending}`,
    `zppz_webhook_deliveries{status="retrying"} ${deliveries.retrying}`,
    `zppz_webhook_deliveries{status="delivering"} ${deliveries.delivering}`,
    `zppz_webhook_deliveries{status="failed"} ${deliveries.failed}`,
    "# HELP zppz_webhook_endpoints_failing Webhook endpoints currently failing.",
    "# TYPE zppz_webhook_endpoints_failing gauge",
    `zppz_webhook_endpoints_failing ${failing}`,
    "# HELP zppz_contest_stage Current contest stage.",
    "# TYPE zppz_contest_stage gauge",
    `zppz_contest_stage{stage="${stage}"} 1`,
    "",
  ].join("\n");
}

function requestOrigin(request: Request): string {
  const url = new URL(request.url);
  return `${url.protocol}//${url.host}`;
}

const idParam = t.Object({ id: t.Numeric() });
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
  .delete("/api/v1/submissions/j-track", ({ request }) => {
    const db = getDb();
    const user = requireUser(db, request);
    requireParticipant(user);
    if (!can(getPhaseStatus(db), "submission")) throw new ApiError(409, "投稿尚未开放");
    const row = db.query("SELECT * FROM submissions WHERE event_id = ? AND user_id = ? AND track = 'j'").get(currentEventId(db), user.id) as Record<string, unknown> | null;
    if (row) db.query("DELETE FROM submissions WHERE id = ?").run(row.id);
    return { message: "J 投稿已删除" };
  })
  .patch(
    "/api/v1/submissions/:id/track",
    ({ request, params, body }) => {
      const db = getDb();
      const user = requireUser(db, request);
      requireParticipant(user);
      if (!can(getPhaseStatus(db), "submission")) throw new ApiError(409, "投稿尚未开放");
      const row = db.query("SELECT * FROM submissions WHERE id = ? AND user_id = ? AND event_id = ?").get(Number(params.id), user.id, currentEventId(db)) as Record<string, unknown> | null;
      if (!row || row.source_song_id == null) throw new ApiError(404, "投稿不存在");
      const next = normalizeTrack(body.track);
      if (next === "j") db.query("UPDATE submissions SET track = 'normal', updated_at = ? WHERE event_id = ? AND user_id = ? AND track = 'j' AND id != ?").run(utcNowSqlite(), currentEventId(db), user.id, row.id);
      db.query("UPDATE submissions SET track = ?, updated_at = ? WHERE id = ?").run(next, utcNowSqlite(), row.id);
      return serializeSubmission(db, db.query("SELECT * FROM submissions WHERE id = ?").get(row.id as number) as Record<string, unknown>);
    },
    { params: idParam, body: t.Object({ track: t.String() }) },
  )
  .get(
    "/api/v1/submissions/:id/download-metadata",
    async ({ request, params }) => {
      const db = getDb();
      const user = requireUser(db, request);
      const row = db.query("SELECT * FROM submissions WHERE id = ? AND event_id = ?").get(Number(params.id), currentEventId(db)) as Record<string, unknown> | null;
      if (!row || (Number(row.user_id) !== user.id && !hasAdminAccess(user) && !hasRole(user, "pool_editor"))) throw new ApiError(404, "投稿不存在");
      return submissionDownloadMetadata(row, `/api/v1/submissions/${row.id}/download`);
    },
    { params: idParam },
  )
  .get(
    "/api/v1/admin/submissions",
    ({ request, query }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
      const limit = Number(query.limit ?? 50);
      const offset = Number(query.offset ?? 0);
      const eventId = currentEventId(db);
      const tracks = (query.tracks ?? query.track ?? "")
        .split(",")
        .map((item) => item.trim())
        .filter((item) => ["normal", "j", "exhibition"].includes(item));
      const trackFilter = tracks.length && tracks.length < 3 ? ` AND track IN (${tracks.map(() => "?").join(",")})` : "";
      const total = (db.query(`SELECT COUNT(*) AS n FROM submissions WHERE event_id = ?${trackFilter}`).get(eventId, ...tracks.slice(0, tracks.length < 3 ? tracks.length : 0)) as { n: number }).n;
      const rows = db
        .query(`SELECT * FROM submissions WHERE event_id = ?${trackFilter} ORDER BY created_at DESC LIMIT ? OFFSET ?`)
        .all(eventId, ...tracks.slice(0, tracks.length < 3 ? tracks.length : 0), limit, offset) as Array<Record<string, unknown>>;
      return { items: rows.map((row) => serializeSubmission(db, row, true)), total, limit, offset };
    },
    { query: t.Object({ limit: t.Optional(t.Numeric({ minimum: 1, maximum: 100 })), offset: t.Optional(t.Numeric({ minimum: 0 })), tracks: t.Optional(t.String()), track: t.Optional(t.String()) }) },
  )
  .post(
    "/api/v1/admin/submissions/:id/upload-intents",
    async ({ request, params, body }) => {
      const db = getDb();
      const user = requireUser(db, request);
      requireRoles(user, ["admin", "pool_editor"]);
      const row = db.query("SELECT * FROM submissions WHERE id = ? AND event_id = ?").get(Number(params.id), currentEventId(db)) as Record<string, unknown> | null;
      if (!row) throw new ApiError(404, "投稿不存在");
      const contentType = body.content_type;
      const id = crypto.randomUUID().replaceAll("-", "");
      const objectKey = `events/${row.event_id}/uploads/${id}/${body.file_name}`;
      const expires = new Date(Date.now() + getSettings().uploadIntentTtlSeconds * 1000).toISOString().replace("T", " ").replace("Z", "");
      const now = utcNowSqlite();
      db.query(
        `INSERT INTO submission_upload_intents (id, event_id, user_id, source_song_id, replace_submission_id, track, file_name, file_size, content_type, object_key, acknowledge_ban_warning, is_admin, status, error_message, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 'pending', '', ?, ?, ?)`,
      ).run(id, row.event_id, user.id, row.source_song_id, row.id, row.track, body.file_name, body.file_size, contentType, objectKey, expires, now, now);
      return { id, upload_url: await getObjectStore().createUploadUrl(id, contentType, objectKey), method: "PUT", headers: { "Content-Type": contentType }, expires_at: expires };
    },
    { params: idParam, body: t.Object({ file_name: t.String({ minLength: 1, maxLength: 255 }), file_size: t.Integer({ exclusiveMinimum: 0 }), content_type: t.String({ minLength: 1, maxLength: 100 }) }) },
  )
  .post(
    "/api/v1/admin/submissions/upload-intents/:intent_id/complete",
    ({ request, params }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
      const intent = db.query("SELECT * FROM submission_upload_intents WHERE id = ? AND is_admin = 1").get(params.intent_id) as Record<string, unknown> | null;
      if (!intent) throw new ApiError(404, "上传意图不存在");
      return serializeProcessingJob(db, enqueueUploadJob(db, intent), true);
    },
    { params: intentParam },
  )
  .get(
    "/api/v1/admin/submissions/upload-intents/:intent_id/status",
    ({ request, params }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
      const job = db.query("SELECT * FROM submission_processing_jobs WHERE upload_intent_id = ?").get(params.intent_id) as Record<string, unknown> | null;
      if (!job) throw new ApiError(404, "处理任务不存在");
      return serializeProcessingJob(db, job, true);
    },
    { params: intentParam },
  )
  .delete(
    "/api/v1/admin/submissions/upload-intents/:intent_id",
    ({ request, params, set }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
      db.query("UPDATE submission_upload_intents SET status='cancelled', updated_at=? WHERE id=?").run(utcNowSqlite(), params.intent_id);
      set.status = 204;
    },
    { params: intentParam },
  )
  .get("/api/v1/admin/submissions/processing-jobs", ({ request }) => {
    const db = getDb();
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    const jobs = db.query("SELECT * FROM submission_processing_jobs ORDER BY created_at DESC LIMIT 200").all() as Array<Record<string, unknown>>;
    return jobs.map((job) => serializeProcessingJob(db, job, true));
  })
  .post(
    "/api/v1/admin/submissions/:id/preview/rebuild",
    async ({ request, params, set }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
      const row = db.query("SELECT * FROM submissions WHERE id = ? AND event_id = ?").get(Number(params.id), currentEventId(db)) as Record<string, unknown> | null;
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
    { params: idParam },
  )
  .post(
    "/api/v1/admin/submissions/:id/resources/rebuild",
    ({ request, params }) => {
      const db = getDb();
      const user = requireUser(db, request);
      requireRoles(user, ["admin", "pool_editor"]);
      const row = db.query("SELECT * FROM submissions WHERE id = ? AND event_id = ?").get(Number(params.id), currentEventId(db)) as Record<string, unknown> | null;
      if (!row) throw new ApiError(404, "投稿不存在");
      const id = crypto.randomUUID().replaceAll("-", "");
      const now = utcNowSqlite();
      db.query(
        `INSERT INTO submission_processing_jobs (id, event_id, user_id, upload_intent_id, job_type, status, stage, attempts, source_song_id, replace_submission_id, result_submission_id, source_storage_path, source_version, error_code, error_message, stage_timings_json, created_at, updated_at)
         VALUES (?, ?, ?, NULL, 'resources_rebuild', 'queued', 'uploaded', 0, ?, ?, ?, ?, '', '', '', '{}', ?, ?)`,
      ).run(id, row.event_id, user.id, row.source_song_id, row.id, row.id, row.storage_path, now, now);
      return serializeProcessingJob(db, db.query("SELECT * FROM submission_processing_jobs WHERE id = ?").get(id) as Record<string, unknown>, true);
    },
    { params: idParam },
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
      for (const row of rows) {
        if (!row) continue;
        await enqueueChartStorageDeletion(db, String(row.storage_path), row.public_storage_path ? String(row.public_storage_path) : null);
        db.query("DELETE FROM submissions WHERE id = ?").run(row.id);
      }
      return { deleted: ids.length, message: `已删除 ${ids.length} 份投稿` };
    },
    { body: t.Object({ ids: t.Array(t.Numeric(), { minItems: 1, maxItems: 500 }) }) },
  )
  .post(
    "/api/v1/admin/submissions/:id/replace",
    async ({ request, params, body }) => {
      const db = getDb();
      const admin = requireUser(db, request);
      requireRoles(admin, ["admin", "pool_editor"]);
      const eventId = currentEventId(db);
      const row = db.query("SELECT * FROM submissions WHERE id = ? AND event_id = ?").get(Number(params.id), eventId) as Record<string, unknown> | null;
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
      params: idParam,
      body: t.Object({
        file: t.File(),
        track: t.Optional(t.String()),
      }),
    },
  )
  .delete(
    "/api/v1/admin/submissions/:id",
    async ({ request, params }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
      const row = db.query("SELECT * FROM submissions WHERE id = ? AND event_id = ?").get(Number(params.id), currentEventId(db)) as Record<string, unknown> | null;
      if (!row) throw new ApiError(404, "投稿不存在");
      await enqueueChartStorageDeletion(db, String(row.storage_path), row.public_storage_path ? String(row.public_storage_path) : null);
      db.query("DELETE FROM submissions WHERE id = ?").run(row.id);
      return { message: "投稿已删除" };
    },
    { params: idParam },
  )
  .get(
    "/api/v1/admin/submissions/download.zip",
    async ({ request, query, cookie }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
      const selected = selectAdminDownloads(db, query.ids, query.tracks, query.track);
      setDownloadConfirmationCookie(cookie, requireDownloadToken(query.download_token ?? null));
      return adminBatchDownload(db, selected.rows);
    },
    { query: t.Object({ ids: t.Optional(t.String()), tracks: t.Optional(t.String()), track: t.Optional(t.String()), download_token: t.Optional(t.String()) }) },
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
    { query: t.Object({ ids: t.Optional(t.String()), tracks: t.Optional(t.String()), track: t.Optional(t.String()) }) },
  )
  .get(
    "/api/v1/admin/submissions/:id/download",
    async ({ request, params }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
      const row = db.query("SELECT * FROM submissions WHERE id = ? AND event_id = ?").get(Number(params.id), currentEventId(db)) as Record<string, unknown> | null;
      if (!row) throw new ApiError(404, "投稿不存在");
      return downloadSubmission(row);
    },
    { params: idParam },
  )
  .get(
    "/api/v1/admin/submissions/:id/download-metadata",
    async ({ request, params }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
      const row = db.query("SELECT * FROM submissions WHERE id = ? AND event_id = ?").get(Number(params.id), currentEventId(db)) as Record<string, unknown> | null;
      if (!row) throw new ApiError(404, "投稿不存在");
      return submissionDownloadMetadata(row, `/api/v1/admin/submissions/${row.id}/download`);
    },
    { params: idParam },
  )
  .get(
    "/api/v1/guess-archive/charts/download.zip",
    async ({ query, cookie }) => {
      const db = getDb();
      const ids = parseCsvIds(query.ids ?? null, { required: true, maxItems: 100, emptyDetail: "请至少选择一张谱面", limitDetail: "一次最多选择 100 张谱面" })!;
      const charts = ids
        .map((id) => db.query("SELECT guess_charts.* FROM guess_charts JOIN events ON events.id = guess_charts.event_id WHERE guess_charts.id = ? AND events.is_current = 0").get(id) as Record<string, unknown> | null)
        .filter((row): row is Record<string, unknown> => Boolean(row));
      setDownloadConfirmationCookie(cookie, requireDownloadToken(query.download_token ?? null));
      return archiveBatchDownload(db, charts, ids.filter((id) => !charts.some((chart) => Number(chart.id) === id)));
    },
    { query: t.Object({ ids: t.String(), download_token: t.Optional(t.String()) }) },
  )
  .get(
    "/api/v1/guess-archive/charts/download-metadata",
    async ({ query }) => {
      const db = getDb();
      const ids = parseCsvIds(query.ids ?? null, { required: true, maxItems: 100, emptyDetail: "请至少选择一张谱面", limitDetail: "一次最多选择 100 张谱面" })!;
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
      if (!chart || chart.source_submission_id == null) throw new ApiError(404, "谱面不存在");
      const sourceType = chart.source_submission_type === "admin" ? "admin_archive" : "submission";
      const source =
        sourceType === "admin_archive"
          ? (db.query("SELECT * FROM admin_guess_archives WHERE id = ?").get(chart.source_submission_id as number) as Record<string, unknown> | null)
          : (db.query("SELECT * FROM submissions WHERE id = ?").get(chart.source_submission_id as number) as Record<string, unknown> | null);
      if (!source) throw new ApiError(404, "谱面不存在");
      const bundle = preparePreviewManifest(db, { eventId: Number(chart.event_id), sourceType, sourceId: Number(source.id), sourceStoragePath: String(source.storage_path) });
      set.headers["cache-control"] = "private, no-store";
      return manifestPayload(db, bundle, requestOrigin(request), Number(chart.source_level_slot));
    },
    { params: chartIdParam },
  )
  .post(
    "/api/v1/admin/guess-game/charts/import",
    async ({ request, body }) => {
      const db = getDb();
      const user = requireUser(db, request);
      requireRoles(user, ["admin", "pool_editor"]);
      const file = body.file;
      const fileName = file.name || "upload";
      const bytes = Buffer.from(await file.arrayBuffer());
      const eventId = currentEventId(db);
      const dir = mkdtempSync(join(tmpdir(), "zppz-admin-import-"));
      const archivePath = join(dir, fileName);
      writeFileSync(archivePath, bytes);
      try {
        const prepared = await prepareArchive(archivePath, join(dir, "assets"));
        const now = utcNowSqlite();
        db.query("INSERT INTO admin_guess_archives (event_id, uploaded_by_id, file_name, storage_path, file_size, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
          eventId,
          user.id,
          fileName,
          archivePath,
          bytes.length,
          now,
          now,
        );
        const archive = db.query("SELECT * FROM admin_guess_archives WHERE event_id = ? ORDER BY id DESC LIMIT 1").get(eventId) as Record<string, unknown>;
        const storagePath = await storePreparedChart({ eventId, sourceKind: "admin", sourceId: Number(archive.id), originalFileName: fileName, prepared });
        db.query("UPDATE admin_guess_archives SET storage_path = ?, updated_at = ? WHERE id = ?").run(storagePath, now, archive.id);
        syncParsedSource(db, eventId, "admin", Number(archive.id), storagePath, prepared.parsed);
        const charts = db.query("SELECT * FROM guess_charts WHERE event_id = ? AND source_submission_type = 'admin' AND source_submission_id = ?").all(eventId, archive.id) as Array<Record<string, unknown>>;
        return { archive_id: archive.id, charts: charts.map((chart) => serializeChart(db, chart, null, true)) };
      } catch (error) {
        if (error instanceof ArchiveParseError) throw new ApiError(400, error.message);
        throw error;
      }
    },
    { body: t.Object({ file: t.File() }) },
  )
  .post(
    "/api/v1/admin/guess-game/charts/batch-delete",
    ({ request, body }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
      const ids = Array.isArray(body.ids) ? [...new Set(body.ids.map(Number))] : [];
      const charts = ids.map((id) => db.query("SELECT * FROM guess_charts WHERE id = ? AND event_id = ?").get(id, currentEventId(db)) as Record<string, unknown> | null);
      const missing = ids.filter((id, index) => !charts[index]);
      if (missing.length) throw new ApiError(404, `谱面不存在：${missing.join(", ")}`);
      for (const chart of charts) if (chart) db.query("DELETE FROM guess_charts WHERE id = ?").run(chart.id);
      recordSources(db, "guess.state", ["GuessChart"]);
      return { deleted: ids.length, message: `已删除 ${ids.length} 张谱面` };
    },
    { body: t.Object({ ids: t.Array(t.Numeric(), { minItems: 1, maxItems: 500 }) }) },
  )
  .put(
    "/api/v1/admin/guess-game/charts/:chart_id",
    ({ request, params, body }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
      const chart = db.query("SELECT * FROM guess_charts WHERE id = ? AND event_id = ?").get(Number(params.chart_id), currentEventId(db)) as Record<string, unknown> | null;
      if (!chart) throw new ApiError(404, "谱面不存在");
      db.query("UPDATE guess_charts SET title=?, author=?, designer=?, level=?, updated_at=? WHERE id=?").run(
        String(body.title ?? chart.title),
        String(body.author ?? chart.author),
        String(body.designer ?? chart.designer),
        String(body.level ?? chart.level),
        utcNowSqlite(),
        chart.id,
      );
      recordSources(db, "guess.state", ["GuessChart"]);
      return serializeChart(db, db.query("SELECT * FROM guess_charts WHERE id = ?").get(chart.id as number) as Record<string, unknown>, null, true);
    },
    { params: chartIdParam, body: t.Object({ title: t.Optional(t.String()), author: t.Optional(t.String()), designer: t.Optional(t.String()), level: t.Optional(t.String()) }) },
  )
  .delete(
    "/api/v1/admin/guess-game/charts/:chart_id",
    ({ request, params }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
      const chart = db.query("SELECT * FROM guess_charts WHERE id = ? AND event_id = ?").get(Number(params.chart_id), currentEventId(db));
      if (!chart) throw new ApiError(404, "谱面不存在");
      db.query("DELETE FROM guess_charts WHERE id = ?").run(Number(params.chart_id));
      recordSources(db, "guess.state", ["GuessChart"]);
      return { message: "谱面已删除" };
    },
    { params: chartIdParam },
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
      return { user: userPayload(user), song_count: songCount, selected: Boolean(current), display_id: current ? String(current.display_id || user.user_code) : user.user_code };
    });
  })
  .put(
    "/api/v1/admin/guess-game/author-candidates",
    ({ request, body }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
      const rows = Array.isArray(body.rows) ? body.rows : [];
      const eventId = currentEventId(db);
      db.query("DELETE FROM guess_author_candidates WHERE event_id = ?").run(eventId);
      const now = utcNowSqlite();
      for (const row of rows) {
        db.query("INSERT INTO guess_author_candidates (event_id, user_id, display_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(eventId, Number(row.user_id), String(row.display_id ?? ""), now, now);
      }
      recordSources(db, "guess.state", ["GuessAuthorCandidate"]);
      return { message: `已保存 ${rows.length} 位谱师的展示 ID`, count: rows.length };
    },
    { body: t.Object({ rows: t.Array(t.Object({ user_id: t.Numeric(), display_id: t.Optional(t.String({ maxLength: 64 })) })) }) },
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
    { query: t.Object({ scope: t.Optional(t.String()), include_details: t.Optional(t.Union([t.Boolean(), t.String()])) }) },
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
    { query: t.Object({ scope: t.Optional(t.String()), limit: t.Optional(t.Numeric({ minimum: 1, maximum: 100 })), offset: t.Optional(t.Numeric({ minimum: 0 })) }) },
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
      const linked = ids.filter((id) => db.query("SELECT id FROM submissions WHERE source_song_id = ?").get(id));
      if (linked.length) throw new ApiError(409, "以下曲目已有投稿，整批未删除");
      for (const id of ids) db.query("DELETE FROM songs WHERE id = ?").run(id);
      return { deleted: ids.length, message: `已删除 ${ids.length} 首曲目` };
    },
    { body: t.Object({ ids: t.Array(t.Numeric(), { minItems: 1, maxItems: 500 }) }) },
  )
  .put(
    "/api/v1/admin/song-pool/:id",
    ({ request, params, body }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
      const song = db.query("SELECT * FROM songs WHERE id = ? AND event_id = ?").get(Number(params.id), currentEventId(db)) as Record<string, unknown> | null;
      if (!song) throw new ApiError(404, "曲目不存在");
      const songName = body.song_name.trim();
      const artist = body.artist.trim();
      enforceSongAllowed(db, songName, artist, Boolean(body.acknowledge_ban_warning));
      db.query("UPDATE songs SET song_name=?, artist=?, song_type=?, remark=?, updated_at=? WHERE id=?").run(songName, artist, String(body.song_type ?? "A").toUpperCase(), String(body.remark ?? ""), utcNowSqlite(), song.id);
      return serializeSong(db, db.query("SELECT * FROM songs WHERE id = ?").get(song.id as number) as Record<string, unknown>, true);
    },
    { params: idParam, body: t.Object({ song_name: t.String({ minLength: 1, maxLength: 200 }), artist: t.String({ minLength: 1, maxLength: 100 }), song_type: t.Optional(t.String({ minLength: 1, maxLength: 1 })), remark: t.Optional(t.String({ maxLength: 500 })), acknowledge_ban_warning: t.Optional(t.Boolean()) }) },
  )
  .delete(
    "/api/v1/admin/song-pool/:id",
    ({ request, params }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
      const song = db.query("SELECT * FROM songs WHERE id = ? AND event_id = ?").get(Number(params.id), currentEventId(db)) as Record<string, unknown> | null;
      if (!song) throw new ApiError(404, "曲目不存在");
      if (db.query("SELECT id FROM submissions WHERE source_song_id = ?").get(song.id)) throw new ApiError(409, "该曲目已有投稿，不能删除");
      db.query("DELETE FROM songs WHERE id = ?").run(song.id);
      return { message: "曲目已删除" };
    },
    { params: idParam },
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
      return { updated: parsedRows.length, message: `已更新 ${parsedRows.length} 首曲目` };
    },
    { body: t.Object({ file: t.File() }) },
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
