import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import { Elysia, t } from "elysia";
import { ApiError } from "../core/errors.ts";
import { hashPassword } from "../core/password.ts";
import { hasAdminAccess, hasRole, isOwner, publicUserPayload, SONG_POOL_IDENTITIES, USER_IDENTITIES, userPayload } from "../core/roles.ts";
import { ensureRoles, loadUserWithRoles, optionalUser, requireUser, setUserRoles } from "../core/session.ts";
import { setSessionCookie } from "./cookies.ts";
import { formatNaiveJson, utcNowSqlite } from "../core/time.ts";
import { phaseSchedule } from "./helpers.ts";
import { getSettings } from "../core/config.ts";
import { getDb } from "../db/client.ts";
import { can, getPhaseStatus, PHASES } from "../modules/events/phasePolicy.ts";
import { recordSources } from "../modules/realtime/outbox.ts";
import { checkSong, createBanImport, enforceQueryRateLimit, enforceSongAllowed, normalizeText, publishBanImport, searchBanEntries, serializeImport, serializePreview } from "../modules/banlist/service.ts";
import { drawForUser, ensureGlobalDraw, getDrawResults, runDraw } from "../modules/draw/service.ts";
import { mySwapPayload, rollForUser, swapAudit } from "../modules/swap/service.ts";
import { eventStreamResponse } from "../modules/realtime/stream.ts";
import { enqueueUploadJob, serializeProcessingJob } from "../modules/submissions/processing.ts";
import { completeLegacyUpload, formFlag } from "../modules/submissions/legacyUpload.ts";
import { getObjectStore } from "../modules/storage/objectStorage.ts";
import { buildZip, fileDownloadDisposition, fileDownloadResponse, parseCsvIds, requireDownloadToken, zipResponse } from "./zipHelpers.ts";
import { ensureCoverThumbnail } from "../modules/assets/sync.ts";
import { manifestPayload, preparePreviewManifest } from "../modules/preview/service.ts";
import { parseLocalAssetToken } from "../modules/preview/tokens.ts";
import {
  cancelSubscription,
  createIntegration,
  createTestDelivery,
  endpointPayload,
  integrationFromRequest,
  integrationPayload,
  retryFailedDeliveries,
  rotateIntegration,
  upsertEndpoint,
  validateAssetSignature,
} from "../modules/webhooks/service.ts";
import { currentEventId, eventRead, fileResponse, latestFile, requireRoles, serializeSong, serializeSubmission } from "./helpers.ts";
import { isExtractedStorage, loadManifest, materializedMembers, memberCompressStored, zipDownloadName } from "../modules/storage/chartStorage.ts";
import { archiveChartDownload, archiveChartMetadata, chartVisible, guessBatchDownload, guessBatchMetadata, guessChartDownload, guessChartMetadata, loveBucket, serializeArchiveChart, serializeChart } from "./remaining.ts";
import { readFileSync } from "node:fs";

const idParam = t.Object({ id: t.Numeric() });
const chartIdParam = t.Object({ chart_id: t.Numeric() });
const intentParam = t.Object({ intent_id: t.String() });
const jobParam = t.Object({ job_id: t.String() });

function gone(): never {
  throw new ApiError(410, "旧式换曲申请已取消，请使用 Stage2 即时换曲");
}

function requireParticipant(user: { identity: string }) {
  if (user.identity !== "participant") throw new ApiError(403, "仅参赛者可以上传投稿");
}

function normalizeTrack(track: unknown, fallback = "normal"): string {
  const value = String(track ?? fallback).trim().toLowerCase();
  if (!["normal", "j", "exhibition"].includes(value)) throw new ApiError(422, "投稿类型必须为 normal、j 或 exhibition");
  return value;
}

function eligibleSong(db: ReturnType<typeof getDb>, eventId: number, userId: number, songId: number) {
  const song = db.query("SELECT * FROM songs WHERE id = ? AND event_id = ?").get(songId, eventId) as Record<string, unknown> | null;
  if (!song) throw new ApiError(404, "候选曲目不存在");
  if (Number(song.submitted_by_id) === userId) return { song, sourceKind: "self" };
  const assignment = db
    .query("SELECT id FROM draw_assignments WHERE event_id = ? AND assigned_to_id = ? AND song_id = ? AND status = 'active'")
    .get(eventId, userId, songId);
  if (!assignment) throw new ApiError(403, "该曲目不在你的投稿候选中");
  return { song, sourceKind: "assigned" };
}

function requestOrigin(request: Request): string {
  const url = new URL(request.url);
  return `${url.protocol}//${url.host}`;
}

export const remainingRoutes = new Elysia({ name: "remaining-routes" })
  .get("/api/v1/events", ({ request, query }) => eventStreamResponse(request, query.after == null ? null : Number(query.after)), {
    query: t.Object({ after: t.Optional(t.Numeric()) }),
  })
  .get("/api/v1/assets/rule/download", () => {
    const file = latestFile("rules", new Set([".pdf"]));
    if (!file) throw new ApiError(404, "暂无规则文件");
    return fileResponse(file, { "cache-control": "no-cache", "content-encoding": "identity", "content-disposition": fileDownloadDisposition(basename(file)) }, "application/pdf");
  })
  .get("/api/v1/assets/rule/view", () => {
    const file = latestFile("rules", new Set([".pdf"]));
    if (!file) throw new ApiError(404, "暂无规则文件");
    return fileResponse(file, { "cache-control": "no-cache", "content-encoding": "identity" }, "application/pdf");
  })
  .get("/api/v1/assets/banlist", () => {
    const file = latestFile("banlists", new Set([".xlsx", ".xls", ".csv"]));
    return { available: Boolean(file), file_name: file ? basename(file) : "", url: file ? "/api/v1/assets/banlist/download" : "" };
  })
  .get("/api/v1/assets/banlist/download", () => {
    const file = latestFile("banlists", new Set([".xlsx", ".xls", ".csv"]));
    if (!file) throw new ApiError(404, "暂无 banlist 文件");
    const suffix = basename(file).toLowerCase();
    const mediaType = suffix.endsWith(".xlsx")
      ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      : suffix.endsWith(".xls")
        ? "application/vnd.ms-excel"
        : "text/csv; charset=utf-8";
    return fileResponse(file, { "cache-control": "public, max-age=300", "content-encoding": "identity", "content-disposition": fileDownloadDisposition(basename(file)) }, mediaType);
  })
  .get("/api/v1/assets/backgrounds/:file_name", ({ params }) => {
    const file = resolve(getSettings().assetsDir, "backgrounds", basename(params.file_name));
    if (!existsSync(file)) throw new ApiError(404, "背景不存在");
    return fileResponse(file, { "cache-control": "public, max-age=31536000, immutable", "content-encoding": "identity" });
  }, { params: t.Object({ file_name: t.String() }) })
  .get("/api/v1/assets/guess-covers/:file_name", ({ params }) => {
    const safe = basename(params.file_name);
    const file = resolve(getSettings().assetsDir, "guess-covers", safe);
    if (safe !== params.file_name || !existsSync(file)) throw new ApiError(404, "猜谱封面不存在");
    return fileResponse(file, { "cache-control": "public, max-age=31536000, immutable", "content-encoding": "identity" });
  }, { params: t.Object({ file_name: t.String() }) })
  .post(
    "/api/v1/song-pool/me",
    ({ request, body }) => {
      const db = getDb();
      const user = requireUser(db, request);
      if (!SONG_POOL_IDENTITIES.has(user.identity)) throw new ApiError(403, "访客身份不参与曲池投曲");
      if (!can(getPhaseStatus(db), "song_pool_edit")) throw new ApiError(409, "当前阶段不能提交曲池");
      const eventId = currentEventId(db);
      const settings = db.query("SELECT * FROM event_settings WHERE event_id = ?").get(eventId) as Record<string, number>;
      const limit = user.identity === "participant" ? settings.participant_song_limit : settings.audience_song_limit;
      const count = (db.query("SELECT COUNT(*) AS n FROM songs WHERE event_id = ? AND submitted_by_id = ?").get(eventId, user.id) as { n: number }).n;
      if (count >= Number(limit)) throw new ApiError(400, `当前身份最多可提交 ${limit} 首曲目`);
      const songName = body.song_name.trim();
      const artist = body.artist.trim();
      const songType = String(body.song_type ?? "A").toUpperCase();
      if (!["A", "B", "C"].includes(songType)) throw new ApiError(422, "song_type is invalid");
      enforceSongAllowed(db, songName, artist, Boolean(body.acknowledge_ban_warning));
      const now = utcNowSqlite();
      db.query("INSERT INTO songs (event_id, submitted_by_id, song_name, artist, song_type, remark, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
        eventId,
        user.id,
        songName,
        artist,
        songType,
        String(body.remark ?? ""),
        now,
        now,
      );
      const song = db.query("SELECT * FROM songs WHERE submitted_by_id = ? ORDER BY id DESC LIMIT 1").get(user.id) as Record<string, unknown>;
      return serializeSong(db, song);
    },
    {
      body: t.Object({
        song_name: t.String({ minLength: 1, maxLength: 200 }),
        artist: t.String({ minLength: 1, maxLength: 100 }),
        song_type: t.Optional(t.String({ minLength: 1, maxLength: 1 })),
        remark: t.Optional(t.String({ maxLength: 500 })),
        acknowledge_ban_warning: t.Optional(t.Boolean()),
      }),
    },
  )
  .put(
    "/api/v1/song-pool/me/:id",
    ({ request, params, body }) => {
      const db = getDb();
      const user = requireUser(db, request);
      if (!SONG_POOL_IDENTITIES.has(user.identity)) throw new ApiError(403, "访客身份不参与曲池投曲");
      if (!can(getPhaseStatus(db), "song_pool_edit")) throw new ApiError(409, "当前阶段不能修改曲池");
      const song = db.query("SELECT * FROM songs WHERE id = ? AND submitted_by_id = ?").get(Number(params.id), user.id) as Record<string, unknown> | null;
      if (!song) throw new ApiError(404, "曲目不存在");
      const songName = body.song_name.trim();
      const artist = body.artist.trim();
      const songType = String(body.song_type ?? "A").toUpperCase();
      if (!["A", "B", "C"].includes(songType)) throw new ApiError(422, "song_type is invalid");
      enforceSongAllowed(db, songName, artist, Boolean(body.acknowledge_ban_warning));
      db.query("UPDATE songs SET song_name=?, artist=?, song_type=?, remark=?, updated_at=? WHERE id=?").run(
        songName,
        artist,
        songType,
        String(body.remark ?? ""),
        utcNowSqlite(),
        song.id,
      );
      return serializeSong(db, db.query("SELECT * FROM songs WHERE id = ?").get(song.id as number) as Record<string, unknown>);
    },
    {
      params: idParam,
      body: t.Object({
        song_name: t.String({ minLength: 1, maxLength: 200 }),
        artist: t.String({ minLength: 1, maxLength: 100 }),
        song_type: t.Optional(t.String({ minLength: 1, maxLength: 1 })),
        remark: t.Optional(t.String({ maxLength: 500 })),
        acknowledge_ban_warning: t.Optional(t.Boolean()),
      }),
    },
  )
  .delete(
    "/api/v1/song-pool/me/:id",
    ({ request, params }) => {
      const db = getDb();
      const user = requireUser(db, request);
      if (!can(getPhaseStatus(db), "song_pool_edit")) throw new ApiError(409, "当前阶段不能删除曲池曲目");
      const song = db.query("SELECT * FROM songs WHERE id = ? AND submitted_by_id = ?").get(Number(params.id), user.id) as Record<string, unknown> | null;
      if (!song) throw new ApiError(404, "曲目不存在");
      if (db.query("SELECT id FROM submissions WHERE source_song_id = ? LIMIT 1").get(song.id as number)) throw new ApiError(409, "该曲目已有投稿，不能删除");
      db.query("DELETE FROM songs WHERE id = ?").run(song.id);
      return { message: "曲目已删除" };
    },
    { params: idParam },
  )
  .post("/api/v1/draw/me", () => {
    drawForUser();
  })
  .post("/api/v1/admin/draw", ({ request }) => {
    const db = getDb();
    requireRoles(requireUser(db, request), ["admin"]);
    return runDraw(db, true).map((row) => {
      const user = loadUserWithRoles(db, Number(row.assigned_to_id))!;
      const song = db.query("SELECT * FROM songs WHERE id = ?").get(row.song_id as number) as Record<string, unknown>;
      return { id: row.id, assigned_to: userPayload(user), song: serializeSong(db, song, true), status: row.status, draw_kind: row.draw_kind, replaces_assignment_id: row.replaces_assignment_id, created_at: formatNaiveJson(String(row.created_at)) };
    });
  })
  .get("/api/v1/admin/draw/results", ({ request }) => {
    const db = getDb();
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    return getDrawResults(db).map((row) => {
      const user = loadUserWithRoles(db, Number(row.assigned_to_id))!;
      const song = db.query("SELECT * FROM songs WHERE id = ?").get(row.song_id as number) as Record<string, unknown>;
      return { id: row.id, assigned_to: userPayload(user), song: serializeSong(db, song, true), status: row.status, draw_kind: row.draw_kind, replaces_assignment_id: row.replaces_assignment_id, created_at: formatNaiveJson(String(row.created_at)) };
    });
  })
  .get("/api/v1/admin/draw/stats", ({ request }) => {
    const db = getDb();
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    const eventId = currentEventId(db);
    const rows = getDrawResults(db);
    const hasSubmission = Boolean(db.query("SELECT id FROM submissions WHERE event_id = ? LIMIT 1").get(eventId) || db.query("SELECT id FROM j_track_submissions WHERE event_id = ? LIMIT 1").get(eventId));
    return {
      assignments: rows.length,
      assigned_users: new Set(rows.map((row) => row.assigned_to_id)).size,
      has_submission: hasSubmission,
      can_redraw: getPhaseStatus(db).active_phase === "submission_1" && !hasSubmission,
    };
  })
  .post(
    "/api/v1/banlist/check",
    ({ request, body, set }) => {
      const db = getDb();
      const user = requireUser(db, request);
      enforceQueryRateLimit(user.id);
      set.headers["cache-control"] = "private, max-age=15";
      return checkSong(db, body.title, body.artist);
    },
    { body: t.Object({ title: t.String({ minLength: 1, maxLength: 200 }), artist: t.String({ minLength: 1, maxLength: 200 }) }) },
  )
  .get(
    "/api/v1/banlist/search",
    ({ request, query, set }) => {
      const db = getDb();
      const user = requireUser(db, request);
      const title = query.title ?? "";
      const artist = query.artist ?? "";
      if (title.trim().length + artist.trim().length < 2) throw new ApiError(422, "至少输入两个字符后再搜索");
      enforceQueryRateLimit(user.id);
      set.headers["cache-control"] = "private, max-age=15";
      return searchBanEntries(db, title, artist);
    },
    { query: t.Object({ title: t.Optional(t.String()), artist: t.Optional(t.String()) }) },
  )
  .get("/api/v1/admin/banlist", ({ request }) => {
    const db = getDb();
    requireRoles(requireUser(db, request), ["admin"]);
    return (db.query("SELECT * FROM ban_imports ORDER BY created_at DESC, id DESC").all() as Array<Record<string, unknown>>).map(serializeImport);
  })
  .post(
    "/api/v1/admin/banlist/import",
    async ({ request, body }) => {
      const db = getDb();
      const user = requireUser(db, request);
      requireRoles(user, ["admin"]);
      const file = body.file;
      if (!file.name.toLowerCase().endsWith(".xlsx")) throw new ApiError(422, "请上传 .xlsx 格式的 Ban 曲文件");
      const raw = Buffer.from(await file.arrayBuffer());
      if (raw.length > 10 * 1024 * 1024) throw new ApiError(413, "Ban 曲 Excel 文件不能超过 10 MB");
      try {
        const record = await createBanImport(db, file.name, raw, user.id);
        return serializePreview(db, record);
      } catch (error) {
        throw new ApiError(400, error instanceof Error ? error.message : String(error));
      }
    },
    { body: t.Object({ file: t.File() }) },
  )
  .get(
    "/api/v1/admin/banlist/:id/preview",
    ({ request, params }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin"]);
      const record = db.query("SELECT * FROM ban_imports WHERE id = ?").get(Number(params.id)) as Record<string, unknown> | null;
      if (!record) throw new ApiError(404, "Ban 曲导入版本不存在");
      return serializePreview(db, record);
    },
    { params: idParam },
  )
  .post(
    "/api/v1/admin/banlist/:id/publish",
    ({ request, params }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin"]);
      return serializeImport(publishBanImport(db, Number(params.id)));
    },
    { params: idParam },
  )
  .post(
    "/api/v1/admin/banlist/aliases",
    ({ request, body }) => {
      const db = getDb();
      const user = requireUser(db, request);
      requireRoles(user, ["admin"]);
      const entry = db.query("SELECT * FROM ban_entries WHERE id = ?").get(body.entry_id);
      if (!entry) throw new ApiError(404, "Ban 曲记录不存在");
      const now = utcNowSqlite();
      db.query(
        "INSERT OR IGNORE INTO ban_aliases (entry_id, song_name, artist, normalized_song_name, normalized_artist, source, confirmed_by_id, confirmed_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'admin', ?, ?, ?, ?)",
      ).run(body.entry_id, body.title.trim(), body.artist.trim(), normalizeText(body.title), normalizeText(body.artist), user.id, now, now, now);
      return { message: "Ban 曲别名已确认", entry_id: body.entry_id };
    },
    { body: t.Object({ entry_id: t.Integer(), title: t.String(), artist: t.String() }) },
  )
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
    return rows.map((row) => serializeChart(db, row, user?.id ?? null));
  })
  .get(
    "/api/v1/guess-game/charts/download.zip",
    async ({ query }) => {
      const db = getDb();
      const ids = parseCsvIds(query.ids ?? null, { required: true, maxItems: 100, emptyDetail: "请至少选择一张谱面", limitDetail: "一次最多选择 100 张谱面" })!;
      const eventId = currentEventId(db);
      const publicOnly = !can(getPhaseStatus(db), "normal_submission_public");
      const charts = ids
        .map((id) => db.query("SELECT * FROM guess_charts WHERE id = ? AND event_id = ?").get(id, eventId) as Record<string, unknown> | null)
        .filter((row): row is Record<string, unknown> => Boolean(row && chartVisible(row, publicOnly)));
      const missing = ids.filter((id) => !charts.some((chart) => Number(chart.id) === id));
      return guessBatchDownload(db, charts, missing, requireDownloadToken(query.download_token ?? null));
    },
    { query: t.Object({ ids: t.String(), download_token: t.Optional(t.String()) }) },
  )
  .get(
    "/api/v1/guess-game/charts/download-metadata",
    async ({ query }) => {
      const db = getDb();
      const ids = parseCsvIds(query.ids ?? null, { required: true, maxItems: 100, emptyDetail: "请至少选择一张谱面", limitDetail: "一次最多选择 100 张谱面" })!;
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
      const chart = db.query("SELECT * FROM guess_charts WHERE id = ?").get(Number(params.chart_id)) as Record<string, unknown> | null;
      if (!chart?.cover_path) throw new ApiError(404, "谱面封面不存在");
      const file = resolve(getSettings().assetsDir, "guess-covers", basename(String(chart.cover_path)));
      if (!existsSync(file)) throw new ApiError(404, "谱面封面不存在");
      return fileResponse(file, { "cache-control": "public, max-age=31536000, immutable", "content-encoding": "identity" });
    },
    { params: chartIdParam },
  )
  .get(
    "/api/v1/guess-game/charts/:chart_id/cover-thumb",
    async ({ params }) => {
      const db = getDb();
      const chart = db.query("SELECT * FROM guess_charts WHERE id = ?").get(Number(params.chart_id)) as Record<string, unknown> | null;
      if (!chart?.cover_path) throw new ApiError(404, "谱面封面不存在");
      const file = resolve(getSettings().assetsDir, "guess-covers", basename(String(chart.cover_path)));
      if (!existsSync(file)) throw new ApiError(404, "谱面封面不存在");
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
      const rows = db.query("SELECT * FROM guess_comments WHERE chart_id = ? ORDER BY created_at").all(Number(params.chart_id)) as Array<Record<string, unknown>>;
      return rows.map((row) => ({ id: row.id, content: row.content, user: publicUserPayload(loadUserWithRoles(db, Number(row.user_id))!), created_at: formatNaiveJson(String(row.created_at)) }));
    },
    { params: chartIdParam },
  )
  .post(
    "/api/v1/guess-game/charts/:chart_id/comments",
    ({ request, params, body }) => {
      const db = getDb();
      const user = requireUser(db, request);
      db.query("INSERT INTO guess_comments (chart_id, user_id, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(Number(params.chart_id), user.id, body.content, utcNowSqlite(), utcNowSqlite());
      const row = db.query("SELECT * FROM guess_comments WHERE user_id = ? ORDER BY id DESC LIMIT 1").get(user.id) as Record<string, unknown>;
      recordSources(db, "guess.state", ["GuessComment"]);
      return { id: row.id, content: row.content, user: publicUserPayload(user), created_at: formatNaiveJson(String(row.created_at)) };
    },
    { params: chartIdParam, body: t.Object({ content: t.String({ minLength: 1, maxLength: 500 }) }) },
  )
  .get(
    "/api/v1/guess-game/charts/:chart_id/preview-manifest",
    async ({ request, params, set }) => {
      const db = getDb();
      const chart = db.query("SELECT * FROM guess_charts WHERE id = ?").get(Number(params.chart_id)) as Record<string, unknown> | null;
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
  .get(
    "/api/v1/guess-game/charts/:chart_id/designer-guess",
    ({ request }) => {
      const db = getDb();
      const user = optionalUser(db, request);
      return { can_guess: Boolean(user && can(getPhaseStatus(db), "author_guess")), candidates: [], my_guess_user_id: null };
    },
    { params: chartIdParam },
  )
  .put(
    "/api/v1/guess-game/charts/:chart_id/designer-guess",
    ({ request, params, body }) => {
      const db = getDb();
      const current = requireUser(db, request);
      if (!can(getPhaseStatus(db), "author_guess")) throw new ApiError(409, "当前阶段不能猜测作者");
      db.query("INSERT OR REPLACE INTO guess_author_guesses (chart_id, user_id, guessed_user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(
        Number(params.chart_id),
        current.id,
        body.guessed_user_id,
        utcNowSqlite(),
        utcNowSqlite(),
      );
      recordSources(db, "guess.state", ["GuessAuthorGuess"]);
      return { message: "已保存谱师猜测" };
    },
    { params: chartIdParam, body: t.Object({ guessed_user_id: t.Integer() }) },
  )
  .delete(
    "/api/v1/guess-game/charts/:chart_id/designer-guess",
    ({ request, params }) => {
      const db = getDb();
      const current = requireUser(db, request);
      if (!can(getPhaseStatus(db), "author_guess")) throw new ApiError(409, "当前阶段不能猜测作者");
      db.query("DELETE FROM guess_author_guesses WHERE chart_id = ? AND user_id = ?").run(Number(params.chart_id), current.id);
      recordSources(db, "guess.state", ["GuessAuthorGuess"]);
      return { message: "已清除谱师猜测" };
    },
    { params: chartIdParam },
  )
  .get(
    "/api/v1/guess-game/charts/:chart_id/author-guess",
    ({ request }) => {
      const db = getDb();
      const user = optionalUser(db, request);
      return { can_guess: Boolean(user && can(getPhaseStatus(db), "author_guess")), candidates: [], my_guess_user_id: null };
    },
    { params: chartIdParam },
  )
  .put(
    "/api/v1/guess-game/charts/:chart_id/author-guess",
    ({ request, params, body }) => {
      const db = getDb();
      const current = requireUser(db, request);
      if (!can(getPhaseStatus(db), "author_guess")) throw new ApiError(409, "当前阶段不能猜测作者");
      db.query("INSERT OR REPLACE INTO guess_author_guesses (chart_id, user_id, guessed_user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(
        Number(params.chart_id),
        current.id,
        body.guessed_user_id,
        utcNowSqlite(),
        utcNowSqlite(),
      );
      recordSources(db, "guess.state", ["GuessAuthorGuess"]);
      return { message: "已保存谱师猜测" };
    },
    { params: chartIdParam, body: t.Object({ guessed_user_id: t.Integer() }) },
  )
  .delete(
    "/api/v1/guess-game/charts/:chart_id/author-guess",
    ({ request, params }) => {
      const db = getDb();
      const current = requireUser(db, request);
      if (!can(getPhaseStatus(db), "author_guess")) throw new ApiError(409, "当前阶段不能猜测作者");
      db.query("DELETE FROM guess_author_guesses WHERE chart_id = ? AND user_id = ?").run(Number(params.chart_id), current.id);
      recordSources(db, "guess.state", ["GuessAuthorGuess"]);
      return { message: "已清除谱师猜测" };
    },
    { params: chartIdParam },
  )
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
      return serializeChart(db, fresh, user?.id ?? null);
    },
    { params: chartIdParam },
  )
  .get("/api/v1/guess-game/vote-quota", ({ request }) => {
    const db = getDb();
    const user = requireUser(db, request);
    const eventId = currentEventId(db);
    const settings = db.query("SELECT * FROM event_settings WHERE event_id = ?").get(eventId) as Record<string, number>;
    const used = { below_14: 0, at_least_14: 0 };
    const rows = db
      .query(
        "SELECT guess_charts.level, guess_charts.love_vote_bucket_override FROM guess_votes JOIN guess_charts ON guess_charts.id = guess_votes.chart_id WHERE guess_charts.event_id = ? AND guess_votes.user_id = ? AND guess_votes.vote_type = 'love' AND guess_charts.source_submission_type != 'exhibition'",
      )
      .all(eventId, user.id) as Array<{ level: string; love_vote_bucket_override: string | null }>;
    for (const row of rows) used[loveBucket(row.level, row.love_vote_bucket_override)] += 1;
    return {
      below_14: { used: used.below_14, limit: settings.true_love_vote_limit_below_14, remaining: Math.max(Number(settings.true_love_vote_limit_below_14) - used.below_14, 0) },
      at_least_14: { used: used.at_least_14, limit: settings.true_love_vote_limit_at_least_14, remaining: Math.max(Number(settings.true_love_vote_limit_at_least_14) - used.at_least_14, 0) },
    };
  })
  .post(
    "/api/v1/guess-game/vote",
    ({ request, body }) => voteChart(request, body, "POST"),
    { body: t.Object({ chart_id: t.Integer(), vote_type: t.String() }) },
  )
  .delete(
    "/api/v1/guess-game/vote",
    ({ request, body }) => voteChart(request, body, "DELETE"),
    { body: t.Object({ chart_id: t.Integer(), vote_type: t.String() }) },
  )
  .get("/api/v1/guess-game/designer-guesses", ({ request }) => {
    const db = getDb();
    const user = optionalUser(db, request);
    const canView = Boolean(user && can(getPhaseStatus(db), "normal_submission_public"));
    if (!canView) return { can_guess: false, candidates: [], states: [] };
    const eventId = currentEventId(db);
    const charts = db.query("SELECT * FROM guess_charts WHERE event_id = ? AND source_submission_type IN ('normal','j') ORDER BY id").all(eventId) as Array<Record<string, unknown>>;
    const candidates = db.query("SELECT user_id, display_id FROM guess_author_candidates WHERE event_id = ?").all(eventId);
    return { can_guess: can(getPhaseStatus(db), "author_guess"), candidates, states: charts.map((chart) => ({ chart_id: chart.id, guessed_user_id: null })) };
  })
  .get("/api/v1/admin/guess-game/charts", ({ request }) => {
    const db = getDb();
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    const rows = db.query("SELECT * FROM guess_charts WHERE event_id = ? ORDER BY created_at DESC").all(currentEventId(db)) as Array<Record<string, unknown>>;
    return rows.map((row) => serializeChart(db, row, null, true));
  })
  .get("/api/v1/guess-archive/editions", () => {
    const db = getDb();
    const rows = db
      .query("SELECT events.id, events.name, events.slug, COUNT(guess_charts.id) AS chart_count FROM events LEFT JOIN guess_charts ON guess_charts.event_id = events.id WHERE events.is_current = 0 GROUP BY events.id ORDER BY events.id DESC")
      .all();
    return rows;
  })
  .get(
    "/api/v1/guess-archive/charts",
    ({ query }) => {
      const db = getDb();
      const eventId = query.event_id;
      const rows = (
        eventId
          ? db.query("SELECT guess_charts.* FROM guess_charts JOIN events ON events.id = guess_charts.event_id WHERE events.is_current = 0 AND guess_charts.event_id = ? ORDER BY guess_charts.id").all(Number(eventId))
          : db.query("SELECT guess_charts.* FROM guess_charts JOIN events ON events.id = guess_charts.event_id WHERE events.is_current = 0 ORDER BY events.id DESC, guess_charts.id").all()
      ) as Array<Record<string, unknown>>;
      const payloads = rows.map((row) => serializeArchiveChart(db, row));
      const submitterId = query.submitter_user_id;
      if (submitterId == null) return payloads;
      return payloads.filter((row) => row.submitter_user_id === Number(submitterId));
    },
    { query: t.Object({ event_id: t.Optional(t.Numeric()), submitter_user_id: t.Optional(t.Numeric()) }) },
  )
  .get(
    "/api/v1/guess-archive/charts/:chart_id",
    ({ params }) => {
      const db = getDb();
      const chart = db.query("SELECT guess_charts.* FROM guess_charts JOIN events ON events.id = guess_charts.event_id WHERE guess_charts.id = ? AND events.is_current = 0").get(Number(params.chart_id)) as Record<string, unknown> | null;
      if (!chart) throw new ApiError(404, "谱面不存在");
      return serializeArchiveChart(db, chart);
    },
    { params: chartIdParam },
  )
  .get(
    "/api/v1/guess-archive/charts/:chart_id/cover",
    ({ params }) => {
      const db = getDb();
      const chart = db.query("SELECT * FROM guess_charts WHERE id = ?").get(Number(params.chart_id)) as Record<string, unknown> | null;
      if (!chart?.cover_path) throw new ApiError(404, "谱面封面不存在");
      return fileResponse(resolve(getSettings().assetsDir, "guess-covers", basename(String(chart.cover_path))), { "cache-control": "public, max-age=31536000, immutable" });
    },
    { params: chartIdParam },
  )
  .get("/api/v1/submissions/targets", ({ request }) => {
    const db = getDb();
    const user = requireUser(db, request);
    requireParticipant(user);
    const eventId = currentEventId(db);
    if (can(getPhaseStatus(db), "submission")) ensureGlobalDraw(db);
    const assigned = new Set((db.query("SELECT song_id FROM draw_assignments WHERE event_id = ? AND assigned_to_id = ? AND status = 'active'").all(eventId, user.id) as Array<{ song_id: number }>).map((row) => row.song_id));
    const songs = (db.query("SELECT * FROM songs WHERE event_id = ? ORDER BY created_at, id").all(eventId) as Array<Record<string, unknown>>).filter(
      (song) => Number(song.submitted_by_id) === user.id || assigned.has(Number(song.id)),
    );
    const submissions = db.query("SELECT * FROM submissions WHERE event_id = ? AND user_id = ?").all(eventId, user.id) as Array<Record<string, unknown>>;
    const bySong = new Map(submissions.filter((row) => row.source_song_id != null).map((row) => [Number(row.source_song_id), row]));
    return {
      is_open: can(getPhaseStatus(db), "submission"),
      targets: songs.map((song) => ({
        song: serializeSong(db, song),
        source_kind: Number(song.submitted_by_id) === user.id ? "self" : "assigned",
        submission: bySong.has(Number(song.id)) ? serializeSubmission(db, bySong.get(Number(song.id))!) : null,
      })),
    };
  })
  .get("/api/v1/submissions", ({ request }) => {
    const db = getDb();
    const user = requireUser(db, request);
    requireParticipant(user);
    const rows = db.query("SELECT * FROM submissions WHERE event_id = ? AND user_id = ? ORDER BY created_at DESC").all(currentEventId(db), user.id) as Array<Record<string, unknown>>;
    return rows.map((row) => serializeSubmission(db, row));
  })
  .post(
    "/api/v1/submissions",
    async ({ request, body }) => {
      const db = getDb();
      const user = requireUser(db, request);
      requireParticipant(user);
      if (!can(getPhaseStatus(db), "submission")) throw new ApiError(409, "投稿尚未开放");
      const track = normalizeTrack(body.track);
      const eventId = currentEventId(db);
      const songId = body.song_id == null || body.song_id === "" ? null : Number(body.song_id);
      let song: Record<string, unknown> | null = null;
      if (track === "exhibition") {
        song = songId == null ? null : eligibleSong(db, eventId, user.id, songId).song;
      } else {
        if (songId == null) throw new ApiError(422, "普通和 J 投稿必须关联候选曲目");
        song = eligibleSong(db, eventId, user.id, songId).song;
      }
      const row = await completeLegacyUpload(db, {
        eventId,
        userId: user.id,
        songId: song ? Number(song.id) : null,
        submissionId: null,
        track,
        file: body.file,
        acknowledgeBanWarning: formFlag(body.acknowledge_ban_warning),
        isAdmin: false,
      });
      return serializeSubmission(db, row);
    },
    {
      body: t.Object({
        file: t.File(),
        song_id: t.Optional(t.Union([t.Numeric(), t.String()])),
        track: t.Optional(t.String()),
        acknowledge_ban_warning: t.Optional(t.Union([t.Boolean(), t.String()])),
      }),
    },
  )
  .post(
    "/api/v1/submissions/:id/replace",
    async ({ request, params, body }) => {
      const db = getDb();
      const user = requireUser(db, request);
      requireParticipant(user);
      if (!can(getPhaseStatus(db), "submission")) throw new ApiError(409, "投稿尚未开放");
      const eventId = currentEventId(db);
      const row = db.query("SELECT * FROM submissions WHERE id = ? AND user_id = ? AND event_id = ?").get(Number(params.id), user.id, eventId) as Record<string, unknown> | null;
      if (!row) throw new ApiError(404, "投稿不存在");
      if (row.source_song_id == null) {
        if (row.track !== "exhibition") throw new ApiError(409, "非场外投稿缺少关联曲目");
        if (body.track != null && normalizeTrack(body.track) !== "exhibition") throw new ApiError(422, "独立场外投稿不能改为普通或 J 投稿");
      } else {
        eligibleSong(db, eventId, user.id, Number(row.source_song_id));
      }
      const updated = await completeLegacyUpload(db, {
        eventId,
        userId: user.id,
        songId: row.source_song_id == null ? null : Number(row.source_song_id),
        submissionId: Number(row.id),
        track: normalizeTrack(body.track, String(row.track)),
        file: body.file,
        acknowledgeBanWarning: formFlag(body.acknowledge_ban_warning),
        isAdmin: false,
      });
      return serializeSubmission(db, updated);
    },
    {
      params: idParam,
      body: t.Object({
        file: t.File(),
        track: t.Optional(t.String()),
        acknowledge_ban_warning: t.Optional(t.Union([t.Boolean(), t.String()])),
      }),
    },
  )
  .post(
    "/api/v1/submissions/upload-intents",
    async ({ request, body }) => {
      const db = getDb();
      const user = requireUser(db, request);
      requireParticipant(user);
      if (!can(getPhaseStatus(db), "submission")) throw new ApiError(409, "投稿尚未开放");
      const track = normalizeTrack(body.track);
      const eventId = currentEventId(db);
      const songId = body.song_id == null ? null : Number(body.song_id);
      const submissionId = body.submission_id == null ? null : Number(body.submission_id);
      if (track !== "exhibition" && songId == null && submissionId == null) throw new ApiError(422, "普通和 J 投稿必须关联候选曲目");
      if (songId != null) eligibleSong(db, eventId, user.id, songId);
      const contentType = body.content_type;
      const id = crypto.randomUUID().replaceAll("-", "");
      const objectKey = `events/${eventId}/uploads/${id}/${body.file_name}`;
      const expires = new Date(Date.now() + getSettings().uploadIntentTtlSeconds * 1000).toISOString().replace("T", " ").replace("Z", "");
      const now = utcNowSqlite();
      db.query(
        `INSERT INTO submission_upload_intents (id, event_id, user_id, source_song_id, replace_submission_id, track, file_name, file_size, content_type, object_key, acknowledge_ban_warning, is_admin, status, error_message, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'pending', '', ?, ?, ?)`,
      ).run(id, eventId, user.id, songId, submissionId, track, body.file_name, body.file_size, contentType, objectKey, body.acknowledge_ban_warning ? 1 : 0, expires, now, now);
      return {
        id,
        upload_url: await getObjectStore().createUploadUrl(id, contentType, objectKey),
        method: "PUT",
        headers: { "Content-Type": contentType },
        expires_at: expires,
      };
    },
    {
      body: t.Object({
        file_name: t.String({ minLength: 1, maxLength: 255 }),
        file_size: t.Integer({ exclusiveMinimum: 0 }),
        track: t.Optional(t.String()),
        song_id: t.Optional(t.Union([t.Integer(), t.Null()])),
        submission_id: t.Optional(t.Union([t.Integer(), t.Null()])),
        content_type: t.String({ minLength: 1, maxLength: 100 }),
        acknowledge_ban_warning: t.Optional(t.Boolean()),
      }),
    },
  )
  .put(
    "/api/v1/submissions/upload-intents/:intent_id/content",
    async ({ request, params, set }) => {
      const db = getDb();
      const user = requireUser(db, request);
      if (getObjectStore().backend !== "local") throw new ApiError(404, "本地上传入口未启用");
      const intent = db.query("SELECT * FROM submission_upload_intents WHERE id = ?").get(params.intent_id) as Record<string, unknown> | null;
      if (!intent || Number(intent.user_id) !== user.id) throw new ApiError(404, "上传意图不存在");
      const bytes = Buffer.from(await request.arrayBuffer());
      if (bytes.length !== Number(intent.file_size)) throw new ApiError(422, "上传文件大小与声明值不一致");
      await getObjectStore().putBytes(String(intent.object_key), bytes, String(intent.content_type));
      set.status = 204;
    },
    { params: intentParam },
  )
  .post(
    "/api/v1/submissions/upload-intents/:intent_id/complete",
    async ({ request, params }) => {
      const db = getDb();
      const user = requireUser(db, request);
      const intent = db.query("SELECT * FROM submission_upload_intents WHERE id = ?").get(params.intent_id) as Record<string, unknown> | null;
      if (!intent || Number(intent.user_id) !== user.id) throw new ApiError(404, "上传意图不存在");
      try {
        const info = await getObjectStore().head(String(intent.object_key));
        if (info.size !== Number(intent.file_size)) throw new ApiError(409, "R2 中尚未找到完整上传文件，请重试");
      } catch (error) {
        if (error instanceof ApiError) throw error;
        throw new ApiError(409, "R2 中尚未找到完整上传文件，请重试");
      }
      return serializeProcessingJob(db, enqueueUploadJob(db, intent));
    },
    { params: intentParam },
  )
  .get(
    "/api/v1/submissions/upload-intents/:intent_id/status",
    ({ request, params }) => {
      const db = getDb();
      const user = requireUser(db, request);
      const job = db.query("SELECT * FROM submission_processing_jobs WHERE upload_intent_id = ?").get(params.intent_id) as Record<string, unknown> | null;
      if (!job || Number(job.user_id) !== user.id) throw new ApiError(404, "处理任务不存在");
      return serializeProcessingJob(db, job);
    },
    { params: intentParam },
  )
  .delete(
    "/api/v1/submissions/upload-intents/:intent_id",
    ({ request, params, set }) => {
      const db = getDb();
      const user = requireUser(db, request);
      const intent = db.query("SELECT * FROM submission_upload_intents WHERE id = ? AND user_id = ?").get(params.intent_id, user.id) as Record<string, unknown> | null;
      if (!intent) throw new ApiError(404, "上传意图不存在");
      db.query("UPDATE submission_upload_intents SET status='cancelled', updated_at=? WHERE id=?").run(utcNowSqlite(), intent.id);
      set.status = 204;
    },
    { params: intentParam },
  )
  .get("/api/v1/submissions/processing-jobs", ({ request }) => {
    const db = getDb();
    const user = requireUser(db, request);
    const jobs = db.query("SELECT * FROM submission_processing_jobs WHERE user_id = ? ORDER BY created_at DESC").all(user.id) as Array<Record<string, unknown>>;
    return jobs.map((job) => serializeProcessingJob(db, job));
  })
  .post(
    "/api/v1/submissions/processing-jobs/:job_id/cancel",
    ({ request, params }) => {
      const db = getDb();
      const user = requireUser(db, request);
      const job = db.query("SELECT * FROM submission_processing_jobs WHERE id = ? AND user_id = ?").get(params.job_id, user.id) as Record<string, unknown> | null;
      if (!job) throw new ApiError(404, "处理任务不存在");
      if (job.status !== "queued") throw new ApiError(409, "任务已经开始处理，无法取消");
      db.query("UPDATE submission_processing_jobs SET status='cancelled', updated_at=? WHERE id=?").run(utcNowSqlite(), job.id);
      return serializeProcessingJob(db, db.query("SELECT * FROM submission_processing_jobs WHERE id = ?").get(job.id as string) as Record<string, unknown>);
    },
    { params: jobParam },
  )
  .get(
    "/api/v1/submissions/:id/download",
    async ({ request, params }) => {
      const db = getDb();
      const user = requireUser(db, request);
      const row = db.query("SELECT * FROM submissions WHERE id = ? AND event_id = ?").get(Number(params.id), currentEventId(db)) as Record<string, unknown> | null;
      if (!row || (Number(row.user_id) !== user.id && !hasAdminAccess(user) && !hasRole(user, "pool_editor"))) throw new ApiError(404, "投稿不存在");
      if (isExtractedStorage(String(row.storage_path))) {
        const manifest = await loadManifest(String(row.storage_path));
        const materialized = await materializedMembers(manifest);
        const entries = Object.entries(materialized.files).map(([name, path]) => ({ name, data: readFileSync(path), stored: memberCompressStored(name) }));
        materialized.cleanup();
        return zipResponse(await buildZip(entries), zipDownloadName(String(row.file_name)), null, "file");
      }
      return fileDownloadResponse(getObjectStore().pathFor(String(row.storage_path)), String(row.file_name));
    },
    { params: idParam },
  )
  .get(
    "/api/v1/submissions/:id/preview-manifest",
    async ({ request, params, set }) => {
      const db = getDb();
      const user = requireUser(db, request);
      const submission = db.query("SELECT * FROM submissions WHERE id = ? AND event_id = ?").get(Number(params.id), currentEventId(db)) as Record<string, unknown> | null;
      if (!submission || (Number(submission.user_id) !== user.id && !hasAdminAccess(user) && !hasRole(user, "pool_editor"))) throw new ApiError(404, "投稿不存在");
      const bundle = preparePreviewManifest(db, { eventId: currentEventId(db), sourceType: "submission", sourceId: Number(submission.id), sourceStoragePath: String(submission.storage_path) });
      set.headers["cache-control"] = "private, no-store";
      return manifestPayload(db, bundle, requestOrigin(request));
    },
    { params: idParam },
  )
  .delete(
    "/api/v1/submissions/:id",
    ({ request, params }) => {
      const db = getDb();
      const user = requireUser(db, request);
      requireParticipant(user);
      if (!can(getPhaseStatus(db), "submission")) throw new ApiError(409, "投稿尚未开放");
      const row = db.query("SELECT * FROM submissions WHERE id = ? AND user_id = ?").get(Number(params.id), user.id);
      if (!row) throw new ApiError(404, "投稿不存在");
      db.query("DELETE FROM submissions WHERE id = ?").run(Number(params.id));
      return { message: "投稿已删除" };
    },
    { params: idParam },
  )
  .get("/api/v1/swap/me", ({ request }) => mySwapPayload(getDb(), requireUser(getDb(), request)))
  .post(
    "/api/v1/swap/me/roll",
    ({ request, body }) => {
      const db = getDb();
      const user = requireUser(db, request);
      const ids = Array.isArray(body.assignment_ids) ? body.assignment_ids.map(Number) : [];
      return rollForUser(db, user, ids, typeof body.mode === "string" ? body.mode : "return_and_draw");
    },
    { body: t.Object({ assignment_ids: t.Array(t.Numeric(), { minItems: 1 }), mode: t.Optional(t.String()) }) },
  )
  .put("/api/v1/swap/me", () => gone())
  .delete("/api/v1/swap/me", () => gone())
  .get("/api/v1/admin/swap/audit", ({ request }) => {
    const db = getDb();
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    return swapAudit(db);
  })
  .post("/api/v1/admin/swap/finalize", ({ request }) => {
    requireRoles(requireUser(getDb(), request), ["admin"]);
    gone();
  })
  .post("/api/v1/admin/swap/validate", ({ request }) => {
    requireRoles(requireUser(getDb(), request), ["admin"]);
    gone();
  })
  .post(
    "/api/v1/admin/swap/requests/:request_id/reject",
    ({ request }) => {
      requireRoles(requireUser(getDb(), request), ["admin"]);
      gone();
    },
    { params: t.Object({ request_id: t.Numeric() }) },
  )
  .get(
    "/api/v1/preview-assets/:token",
    ({ params }) => {
      if (getObjectStore().backend !== "local") throw new ApiError(404, "资源不存在");
      try {
        const parsed = parseLocalAssetToken(params.token);
        const pathOnDisk = getObjectStore().pathFor(parsed.key);
        if (!existsSync(pathOnDisk)) throw new ApiError(404, "资源不存在");
        return fileResponse(pathOnDisk, { "cache-control": "private, max-age=60", "accept-ranges": "bytes" }, parsed.mime);
      } catch (error) {
        if (error instanceof Error && error.name === "TimeoutError") throw new ApiError(410, "预览地址已过期");
        throw new ApiError(404, "资源不存在");
      }
    },
    { params: t.Object({ token: t.String() }) },
  )
  .get("/api/v1/admin/webhook-integrations", ({ request }) => {
    const db = getDb();
    requireRoles(requireUser(db, request), ["owner"]);
    return (db.query("SELECT * FROM webhook_integrations ORDER BY created_at DESC").all() as Array<Record<string, unknown>>).map((row) => integrationPayload(db, row));
  })
  .post(
    "/api/v1/admin/webhook-integrations",
    ({ request, body, set }) => {
      const db = getDb();
      const owner = requireUser(db, request);
      requireRoles(owner, ["owner"]);
      const created = createIntegration(db, body.name, owner.id);
      set.status = 201;
      return { integration_id: created.integration.id, integration_token: created.token, webhook_secret: created.secret };
    },
    { body: t.Object({ name: t.String({ minLength: 1, maxLength: 120 }) }) },
  )
  .post(
    "/api/v1/admin/webhook-integrations/:integration_id/rotate-credentials",
    ({ request, params }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["owner"]);
      const integration = db.query("SELECT * FROM webhook_integrations WHERE id = ? AND is_active = 1").get(params.integration_id) as Record<string, unknown> | null;
      if (!integration) throw new ApiError(404, "Webhook integration not found");
      const rotated = rotateIntegration(db, integration);
      return { integration_id: integration.id, integration_token: rotated.token, webhook_secret: rotated.secret };
    },
    { params: t.Object({ integration_id: t.String() }) },
  )
  .post(
    "/api/v1/admin/webhook-integrations/:integration_id/test",
    ({ request, params, set }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["owner"]);
      const integration = db.query("SELECT * FROM webhook_integrations WHERE id = ? AND is_active = 1").get(params.integration_id) as Record<string, unknown> | null;
      if (!integration) throw new ApiError(404, "Webhook integration not found");
      set.status = 202;
      return { event_id: createTestDelivery(db, integration).id, status: "queued" };
    },
    { params: t.Object({ integration_id: t.String() }) },
  )
  .post(
    "/api/v1/admin/webhook-integrations/:integration_id/retry-failed",
    ({ request, params }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["owner"]);
      const integration = db.query("SELECT * FROM webhook_integrations WHERE id = ? AND is_active = 1").get(params.integration_id) as Record<string, unknown> | null;
      if (!integration) throw new ApiError(404, "Webhook integration not found");
      const retried = retryFailedDeliveries(db, integration);
      return { message: `Queued ${retried} failed deliveries`, retried };
    },
    { params: t.Object({ integration_id: t.String() }) },
  )
  .delete(
    "/api/v1/admin/webhook-integrations/:integration_id",
    ({ request, params, set }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["owner"]);
      db.query("UPDATE webhook_integrations SET is_active=0, revoked_at=?, updated_at=? WHERE id=?").run(utcNowSqlite(), utcNowSqlite(), params.integration_id);
      set.status = 204;
    },
    { params: t.Object({ integration_id: t.String() }) },
  )
  .put(
    "/api/v1/integrations/webhook-subscription",
    ({ request, body }) => {
      const db = getDb();
      const integration = integrationFromRequest(request, db);
      const endpoint = upsertEndpoint(db, integration, body.callback_url, Array.isArray(body.events) ? body.events.map(String) : [], Number(body.schema_version ?? 1));
      db.query("UPDATE webhook_endpoints SET status='active', verified_at=?, activated_at=?, updated_at=? WHERE id=?").run(utcNowSqlite(), utcNowSqlite(), utcNowSqlite(), endpoint.id);
      return endpointPayload(db.query("SELECT * FROM webhook_endpoints WHERE id = ?").get(endpoint.id as string) as Record<string, unknown>);
    },
    { body: t.Object({ callback_url: t.String({ minLength: 1, maxLength: 1000 }), events: t.Array(t.String(), { minItems: 1, maxItems: 2 }), schema_version: t.Optional(t.Numeric()) }) },
  )
  .get("/api/v1/integrations/webhook-subscription", ({ request }) => {
    const db = getDb();
    const integration = integrationFromRequest(request, db);
    const endpoint = db.query("SELECT * FROM webhook_endpoints WHERE integration_id = ?").get(integration.id as string) as Record<string, unknown> | null;
    if (!endpoint || endpoint.status === "revoked") throw new ApiError(404, "Webhook subscription not found");
    return endpointPayload(endpoint);
  })
  .delete("/api/v1/integrations/webhook-subscription", ({ request, set }) => {
    cancelSubscription(getDb(), integrationFromRequest(request, getDb()));
    set.status = 204;
  })
  .post("/api/v1/integrations/webhook-subscription/test", ({ request, set }) => {
    const db = getDb();
    const integration = integrationFromRequest(request, db);
    set.status = 202;
    return { event_id: createTestDelivery(db, integration).id, status: "queued" };
  })
  .get(
    "/api/v1/integrations/webhook-assets/:asset_id",
    async ({ params, query }) => {
      const db = getDb();
      validateAssetSignature(params.asset_id, query.endpoint ?? "", Number(query.expires), query.signature ?? "");
      const asset = db.query("SELECT * FROM webhook_event_assets WHERE id = ?").get(params.asset_id) as Record<string, unknown> | null;
      if (!asset) throw new ApiError(404, "Webhook cover asset not found");
      const bytes = await getObjectStore().getBytes(String(asset.object_key));
      return new Response(bytes, { headers: { "content-type": String(asset.content_type), "cache-control": "private, max-age=3600", "content-encoding": "identity" } });
    },
    {
      params: t.Object({ asset_id: t.String() }),
      query: t.Object({ endpoint: t.Optional(t.String()), expires: t.Optional(t.Numeric()), signature: t.Optional(t.String()) }),
    },
  )
  .put(
    "/api/v1/admin/users/:id",
    ({ request, params, body }) => {
      const db = getDb();
      const actor = requireUser(db, request);
      requireRoles(actor, ["admin"]);
      const user = loadUserWithRoles(db, Number(params.id));
      if (!user) throw new ApiError(404, "用户不存在");
      const requestedRoles = new Set((Array.isArray(body.roles) ? body.roles : []).map(String));
      const targetIsOwner = isOwner(user);
      const targetIsAdmin = hasRole(user, "admin");
      if (requestedRoles.has("owner") !== targetIsOwner) throw new ApiError(403, "owner role can only be changed by the backend CLI");
      const nextActive = body.is_active !== false;
      if (targetIsOwner && nextActive !== Boolean(user.is_active)) throw new ApiError(403, "owner account status can only be changed by the backend CLI");
      if (!isOwner(actor)) {
        if (requestedRoles.has("admin") !== targetIsAdmin) throw new ApiError(403, "only the owner can change administrator roles");
        if ((targetIsAdmin || targetIsOwner) && nextActive !== Boolean(user.is_active)) throw new ApiError(403, "only the owner can change privileged account status");
      }
      const removesActiveAdmin = Boolean(user.is_active) && targetIsAdmin && (!requestedRoles.has("admin") || !nextActive);
      if (removesActiveAdmin) {
        const another = db
          .query(
            "SELECT users.id FROM users JOIN user_roles ON user_roles.user_id = users.id JOIN roles ON roles.id = user_roles.role_id WHERE roles.name IN ('admin','owner') AND users.is_active = 1 AND users.id != ? LIMIT 1",
          )
          .get(user.id);
        if (!another) throw new ApiError(409, "至少需要保留一名启用中的管理员");
      }
      const roles = ensureRoles(db);
      const requested = new Set([...requestedRoles].filter((name) => roles[name] && name !== "owner" && !USER_IDENTITIES.has(name)));
      if (targetIsOwner) requested.add("owner");
      const identity = String(body.identity ?? user.identity);
      if (roles[identity]) requested.add(identity);
      db.query("UPDATE users SET display_name=?, identity=?, is_active=?, updated_at=? WHERE id=?").run(String(body.display_name ?? user.display_name), identity, nextActive ? 1 : 0, utcNowSqlite(), user.id);
      setUserRoles(db, user.id, [...requested].map((name) => roles[name]!.id));
      return userPayload(loadUserWithRoles(db, user.id)!);
    },
    {
      params: idParam,
      body: t.Object({
        roles: t.Array(t.String()),
        is_active: t.Optional(t.Boolean()),
        identity: t.String(),
        display_name: t.Optional(t.String()),
      }),
    },
  )
  .post(
    "/api/v1/admin/users/reset-password",
    async ({ request, body }) => {
      const db = getDb();
      const actor = requireUser(db, request);
      requireRoles(actor, ["admin"]);
      const user = loadUserWithRoles(db, body.user_id);
      if (!user) throw new ApiError(404, "用户不存在");
      if (isOwner(user)) throw new ApiError(403, "owner 账号密码不能通过管理接口重置");
      if ((hasRole(user, "admin") || isOwner(user)) && !isOwner(actor)) throw new ApiError(403, "only the owner can reset administrator passwords");
      db.query("UPDATE users SET password_hash=?, updated_at=? WHERE id=?").run(await hashPassword(body.new_password), utcNowSqlite(), user.id);
      db.query("DELETE FROM user_sessions WHERE user_id = ?").run(user.id);
      return { message: "密码已重置，该账号的登录会话已全部注销" };
    },
    { body: t.Object({ user_id: t.Integer(), new_password: t.String({ minLength: 6, maxLength: 128 }) }) },
  )
  .post(
    "/api/v1/admin/events/rotate",
    ({ request, body }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin"]);
      if (body.confirmation !== "归档并开启新届") throw new ApiError(400, "请输入准确的确认词：归档并开启新届");
      const name = String(body.name ?? "").trim();
      const slug = String(body.slug ?? "").trim().toLowerCase();
      if (!name) throw new ApiError(400, "请输入新届名称");
      if (!/^[a-z0-9-]+$/.test(slug)) throw new ApiError(400, "slug 只能包含小写字母、数字与连字符");
      if (db.query("SELECT id FROM events WHERE slug = ?").get(slug)) throw new ApiError(409, "该 slug 已被使用");
      const archivedId = currentEventId(db);
      db.query("UPDATE submissions SET public_storage_path=NULL, public_package_status='purged', public_package_message='届已归档，公开包已删除' WHERE event_id = ?").run(archivedId);
      db.query("UPDATE events SET is_current = 0, updated_at = ? WHERE id = ?").run(utcNowSqlite(), archivedId);
      const now = utcNowSqlite();
      db.query("INSERT INTO events (name, slug, is_current, created_at, updated_at) VALUES (?, ?, 1, ?, ?)").run(name, slug, now, now);
      const current = db.query("SELECT id FROM events WHERE slug = ?").get(slug) as { id: number };
      db.query(
        `INSERT INTO event_settings (event_id, participant_song_limit, audience_song_limit, draw_songs_per_participant, true_love_vote_limit_below_14, true_love_vote_limit_at_least_14, funny_vote_limit, announcement_text, guess_chart_metadata_version, phase_mode, created_at, updated_at) VALUES (?, 5, 3, 1, 3, 3, 3, '', 1, 'auto', ?, ?)`,
      ).run(current.id, now, now);
      recordSources(db, "contest.updated", ["Event", "EventSetting"]);
      return {
        message: `已归档并开启「${name}」`,
        archived_event: eventRead(db, archivedId),
        current_event: eventRead(db, current.id),
        purged_public_packages: 0,
      };
    },
    { body: t.Object({ confirmation: t.String({ minLength: 1, maxLength: 100 }), name: t.String({ minLength: 1, maxLength: 200 }), slug: t.String({ minLength: 1, maxLength: 120 }) }) },
  )
  .put(
    "/api/v1/admin/event/phases",
    ({ request, body }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin"]);
      const eventId = currentEventId(db);
      const phases = Array.isArray(body.phases) ? body.phases : [];
      const previousPhases = (db.query("SELECT COUNT(*) AS n FROM event_phases WHERE event_id = ?").get(eventId) as { n: number }).n;
      db.query("DELETE FROM event_phases WHERE event_id = ?").run(eventId);
      const now = utcNowSqlite();
      for (const phase of phases) {
        if (!PHASES.includes(String(phase.phase) as (typeof PHASES)[number])) continue;
        db.query("INSERT INTO event_phases (event_id, phase, starts_at, ends_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(
          eventId,
          phase.phase,
          String(phase.starts_at).replace("T", " ").replace("Z", ""),
          String(phase.ends_at).replace("T", " ").replace("Z", ""),
          now,
          now,
        );
      }
      db.query("UPDATE event_settings SET phase_mode=?, manual_phase=?, updated_at=? WHERE event_id=?").run(String(body.phase_mode ?? "auto"), body.phase_mode === "manual" ? body.manual_phase : null, now, eventId);
      recordSources(db, "contest.updated", previousPhases || phases.length ? ["EventPhase", "EventSetting"] : ["EventSetting"]);
      return phaseSchedule(db);
    },
    {
      body: t.Object({
        phases: t.Array(t.Object({ phase: t.String(), starts_at: t.String(), ends_at: t.String() })),
        phase_mode: t.Optional(t.String()),
        manual_phase: t.Optional(t.Union([t.String(), t.Null()])),
      }),
    },
  )
  .post(
    "/api/v1/admin/reset",
    ({ request, body, cookie }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin"]);
      if (body.confirmation !== "清除全部数据") throw new ApiError(400, "请输入准确的确认词：清除全部数据");
      for (const table of ["guess_votes", "guess_comments", "guess_author_guesses", "guess_charts", "submissions", "draw_assignments", "songs", "swap_request_items", "swap_requests", "swap_rounds"]) {
        db.query(`DELETE FROM ${table}`).run();
      }
      setSessionCookie(cookie, null);
      return { message: "已清除全部数据" };
    },
    { body: t.Object({ confirmation: t.String({ minLength: 1, maxLength: 100 }) }) },
  )
  .get("/api/v1/admin/song-pool", ({ request }) => {
    const db = getDb();
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    const songs = db.query("SELECT * FROM songs WHERE event_id = ? ORDER BY created_at DESC").all(currentEventId(db)) as Array<Record<string, unknown>>;
    return songs.map((song) => serializeSong(db, song, true));
  });

function voteChart(request: Request, body: { chart_id: number; vote_type: string }, method: "POST" | "DELETE") {
  const db = getDb();
  const user = requireUser(db, request);
  if (!can(getPhaseStatus(db), "quality_vote")) throw new ApiError(409, "当前阶段不能投票");
  const chartId = body.chart_id;
  const voteType = body.vote_type;
  if (!["love", "funny"].includes(voteType)) throw new ApiError(400, "投票类型只能是 love 或 funny");
  const chart = db.query("SELECT * FROM guess_charts WHERE id = ? AND event_id = ?").get(chartId, currentEventId(db)) as Record<string, unknown> | null;
  if (!chart) throw new ApiError(404, "谱面不存在");
  if (method === "POST") {
    const existing = db.query("SELECT id FROM guess_votes WHERE chart_id = ? AND user_id = ? AND vote_type = ?").get(chartId, user.id, voteType);
    if (!existing) {
      if (voteType === "love") {
        const bucket = loveBucket(String(chart.level), chart.love_vote_bucket_override);
        const settings = db.query("SELECT * FROM event_settings WHERE event_id = ?").get(currentEventId(db)) as Record<string, number>;
        const used = (
          db
            .query(
              "SELECT guess_charts.level, guess_charts.love_vote_bucket_override FROM guess_votes JOIN guess_charts ON guess_charts.id = guess_votes.chart_id WHERE guess_charts.event_id = ? AND guess_votes.user_id = ? AND guess_votes.vote_type = 'love' AND guess_charts.source_submission_type != 'exhibition'",
            )
            .all(currentEventId(db), user.id) as Array<{ level: string; love_vote_bucket_override: string | null }>
        ).filter((row) => loveBucket(row.level, row.love_vote_bucket_override) === bucket).length;
        const limit = bucket === "below_14" ? Number(settings.true_love_vote_limit_below_14) : Number(settings.true_love_vote_limit_at_least_14);
        if (used >= limit) throw new ApiError(400, `你的 ${bucket === "below_14" ? "<14 真爱票" : "≥14 真爱票"}额度已用完`);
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
  const myVotes = (db.query("SELECT vote_type FROM guess_votes WHERE chart_id = ? AND user_id = ?").all(chartId, user.id) as Array<{ vote_type: string }>).map((row) => row.vote_type);
  return { message: method === "POST" ? "已投票" : "已取消投票", my_votes: myVotes.sort(), vote_counts: { love: 0, funny: 0 } };
}
