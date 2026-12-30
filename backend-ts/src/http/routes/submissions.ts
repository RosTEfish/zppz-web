import { Elysia, t } from "elysia";
import { hasAdminAccess, hasRole } from "../../core/roles.ts";
import { requireUser } from "../../core/session.ts";
import { getDb, getRow, type Row } from "../../db/client.ts";
import { ensureGlobalDraw } from "../../modules/draw/service.ts";
import { can, getPhaseStatus } from "../../modules/events/phasePolicy.ts";
import { chartPreviewManifest, manifestPayload, preparePreviewManifest } from "../../modules/preview/service.ts";
import { cancelProcessingJob, enqueueResourceRebuild, listVisibleJobs, serializeProcessingJob } from "../../modules/submissions/processing.ts";
import {
  backfillReadmeFlags,
  deleteSubmissions,
  eligibleSong,
  moveSubmissionTrack,
  normalizeTrack,
  parseTracks,
  requireParticipant,
  requireSubmissionPhase,
} from "../../modules/submissions/support.ts";
import { cancelIntent, completeLegacyUpload, confirmIntent, createAdminIntent, createParticipantIntent, formFlag, intentStatus, writeLocalIntentContent } from "../../modules/submissions/uploads.ts";
import { MAX_BATCH_FILES, parseCsvIds, requireDownloadToken } from "../../modules/storage/downloads.ts";
import { ApiError } from "../../core/errors.ts";
import { requireRolesBeforeValidation, requireUserBeforeValidation } from "../authGuard.ts";
import { setDownloadConfirmationCookie } from "../cookies.ts";
import { currentEventId, requireRoles, serializeSong, serializeSubmission } from "../helpers.ts";
import { intentParam, jobParam, requestOrigin, submissionIdParam } from "../params.ts";
import { adminBatchDownload, adminBatchMetadata, submissionDownload, submissionDownloadMetadata } from "../remaining.ts";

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

export function createSubmissionRoutes() {
  // Deprecated multipart upload routes and the legacy j-track route remain
  // because Python still exposes them and old clients may still call them.
  return new Elysia({ name: "submission-routes" })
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
        // FastAPI resolves auth dependencies before validating the body.
        transform: ({ request }) => {
          requireUser(getDb(), request);
        },
        body: t.Object({
          file: t.File(),
          song_id: t.Optional(t.Union([t.Numeric(), t.String()])),
          track: t.Optional(t.String()),
          acknowledge_ban_warning: t.Optional(t.Union([t.Boolean(), t.String()])),
        }),
      },
    )
    .post(
      "/api/v1/submissions/:submission_id/replace",
      async ({ request, params, body }) => {
        const db = getDb();
        const user = requireUser(db, request);
        requireParticipant(user);
        if (!can(getPhaseStatus(db), "submission")) throw new ApiError(409, "投稿尚未开放");
        const eventId = currentEventId(db);
        const row = db.query("SELECT * FROM submissions WHERE id = ? AND user_id = ? AND event_id = ?").get(Number(params.submission_id), user.id, eventId) as Record<string, unknown> | null;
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
        ...requireUserBeforeValidation(),
        params: submissionIdParam,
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
        return createParticipantIntent(db, requireUser(db, request), body);
      },
      {
        ...requireUserBeforeValidation(),
        body: t.Object({
          song_id: t.Optional(t.Union([t.Integer(), t.Null()])),
          submission_id: t.Optional(t.Union([t.Integer(), t.Null()])),
          track: t.Optional(t.String()),
          file_name: t.String({ minLength: 1, maxLength: 255 }),
          file_size: t.Integer({ exclusiveMinimum: 0 }),
          content_type: t.String({ minLength: 1, maxLength: 100 }),
          acknowledge_ban_warning: t.Optional(t.Boolean()),
        }),
      },
    )
    .put(
      "/api/v1/submissions/upload-intents/:intent_id/content",
      async ({ request, params, set }) => {
        const db = getDb();
        await writeLocalIntentContent(db, requireUser(db, request), params.intent_id, request);
        set.status = 204;
      },
      { ...requireUserBeforeValidation(), params: intentParam, parse: "none" },
    )
    .post(
      "/api/v1/submissions/upload-intents/:intent_id/complete",
      ({ request, params }) => {
        const db = getDb();
        return confirmIntent(db, requireUser(db, request), params.intent_id, false);
      },
      { ...requireUserBeforeValidation(), params: intentParam },
    )
    .get(
      "/api/v1/submissions/upload-intents/:intent_id/status",
      ({ request, params }) => {
        const db = getDb();
        return intentStatus(db, requireUser(db, request), params.intent_id, false);
      },
      { ...requireUserBeforeValidation(), params: intentParam },
    )
    .delete(
      "/api/v1/submissions/upload-intents/:intent_id",
      async ({ request, params, set }) => {
        const db = getDb();
        await cancelIntent(db, requireUser(db, request), params.intent_id, false);
        set.status = 204;
      },
      { ...requireUserBeforeValidation(), params: intentParam },
    )
    .get("/api/v1/submissions/processing-jobs", ({ request }) => {
      const db = getDb();
      const user = requireUser(db, request);
      return listVisibleJobs(db, currentEventId(db), user.id).map((job) => serializeProcessingJob(db, job));
    })
    .post(
      "/api/v1/submissions/processing-jobs/:job_id/cancel",
      async ({ request, params }) => {
        const db = getDb();
        const user = requireUser(db, request);
        const job = getRow(db, "SELECT id FROM submission_processing_jobs WHERE id = ? AND user_id = ? AND event_id = ?", params.job_id, user.id, currentEventId(db));
        if (!job) throw new ApiError(404, "后台任务不存在");
        return serializeProcessingJob(db, await cancelProcessingJob(db, job.id));
      },
      { ...requireUserBeforeValidation(), params: jobParam },
    )
    .get(
      "/api/v1/submissions/:submission_id/download",
      async ({ request, params }) => {
        const db = getDb();
        const user = requireUser(db, request);
        const row = db.query("SELECT * FROM submissions WHERE id = ? AND event_id = ?").get(Number(params.submission_id), currentEventId(db)) as Record<string, unknown> | null;
        if (!row || (Number(row.user_id) !== user.id && !hasAdminAccess(user) && !hasRole(user, "pool_editor"))) throw new ApiError(404, "投稿不存在");
        return submissionDownload(row);
      },
      { ...requireUserBeforeValidation(), params: submissionIdParam },
    )
    .get(
      "/api/v1/submissions/:submission_id/preview-manifest",
      async ({ request, params, set }) => {
        const db = getDb();
        const user = requireUser(db, request);
        const submission = db.query("SELECT * FROM submissions WHERE id = ? AND event_id = ?").get(Number(params.submission_id), currentEventId(db)) as Record<string, unknown> | null;
        if (!submission || (Number(submission.user_id) !== user.id && !hasAdminAccess(user) && !hasRole(user, "pool_editor"))) throw new ApiError(404, "投稿不存在");
        const bundle = preparePreviewManifest(db, { eventId: currentEventId(db), sourceType: "submission", sourceId: Number(submission.id), sourceStoragePath: String(submission.storage_path) });
        set.headers["cache-control"] = "private, no-store";
        return manifestPayload(db, bundle, requestOrigin(request));
      },
      { ...requireUserBeforeValidation(), params: submissionIdParam },
    )
    .delete(
      "/api/v1/submissions/:submission_id",
      async ({ request, params }) => {
        const db = getDb();
        const user = requireUser(db, request);
        requireParticipant(user);
        requireSubmissionPhase(db);
        const row = getRow(db, "SELECT * FROM submissions WHERE id = ? AND user_id = ? AND event_id = ?", Number(params.submission_id), user.id, currentEventId(db));
        if (!row) throw new ApiError(404, "投稿不存在");
        await deleteSubmissions(db, [row]);
        return { message: "投稿已删除" };
      },
      { ...requireUserBeforeValidation(), params: submissionIdParam },
    )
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
    );
}
