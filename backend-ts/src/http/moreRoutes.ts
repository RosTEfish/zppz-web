import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { createHash, timingSafeEqual } from "node:crypto";
import { ApiError } from "../core/errors.ts";
import { hasAdminAccess } from "../core/roles.ts";
import { optionalUser, requireUser } from "../core/session.ts";
import { formatNaiveJson, utcNowSqlite } from "../core/time.ts";
import { getSettings } from "../core/config.ts";
import { getDb } from "../db/client.ts";
import { can, getPhaseStatus } from "../modules/events/phasePolicy.ts";
import { recordDomainEvent } from "../modules/realtime/outbox.ts";
import { enforceSongAllowed } from "../modules/banlist/service.ts";
import { enqueueUploadJob, rebuildEventCharts, serializeProcessingJob, syncParsedSource } from "../modules/submissions/processing.ts";
import { getObjectStore } from "../modules/storage/objectStorage.ts";
import { fileDownloadResponse, parseCsvIds } from "../modules/storage/downloads.ts";
import { ensureCoverThumbnail } from "../modules/assets/sync.ts";
import { ensurePreviewBundle, manifestPayload } from "../modules/preview/service.ts";
import { enqueueChartStorageDeletion, isExtractedStorage, loadManifest, materializedMembers, storePreparedChart, zipDownloadName } from "../modules/storage/chartStorage.ts";
import { ArchiveParseError, prepareArchive } from "../modules/guessGame/importer.ts";
import { currentEventId, empty, fileResponse, json, query, readJson, requireInt, requireRoles, requireString, serializeSong, serializeSubmission } from "./helpers.ts";
import { chartZip, serializeChart } from "./remaining.ts";
import { buildGuessDetails, buildGuessStats } from "../modules/guessGame/stats.ts";
import { userPayload } from "../core/roles.ts";
import { loadUserWithRoles } from "../core/session.ts";

function requireParticipant(user: { identity: string }) {
  if (user.identity !== "participant") throw new ApiError(403, "仅参赛者可以上传投稿");
}

function normalizeTrack(track: unknown, fallback = "normal"): string {
  const value = String(track ?? fallback).trim().toLowerCase();
  if (!["normal", "j", "exhibition"].includes(value)) throw new ApiError(422, "投稿类型必须为 normal、j 或 exhibition");
  return value;
}

async function readUpload(request: Request): Promise<{ fileName: string; bytes: Buffer; fields: Record<string, string> }> {
  const form = await request.formData();
  const file = form.get("file");
  if (!(file instanceof File)) throw new ApiError(422, "file: Field required");
  const fields: Record<string, string> = {};
  for (const [key, value] of form.entries()) {
    if (typeof value === "string") fields[key] = value;
  }
  return { fileName: file.name || "upload", bytes: Buffer.from(await file.arrayBuffer()), fields };
}

function csvEscape(value: unknown): string {
  const text = String(value ?? "");
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function parseCsv(text: string): { headers: string[]; rows: Record<string, string>[] } {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).filter((line) => line.trim());
  if (!lines.length) return { headers: [], rows: [] };
  const headers = lines[0]!.split(",").map((item) => item.trim());
  const rows = lines.slice(1).map((line) => {
    const cells = line.split(",");
    return Object.fromEntries(headers.map((header, index) => [header, (cells[index] ?? "").trim()]));
  });
  return { headers, rows };
}

function findHeader(headers: string[], names: string[], required = true): string | null {
  const found = headers.find((header) => names.includes(header));
  if (!found && required) throw new ApiError(400, "CSV 缺少表头");
  return found ?? null;
}

async function downloadSubmission(row: Record<string, unknown>) {
  if (isExtractedStorage(String(row.storage_path))) {
    const manifest = await loadManifest(String(row.storage_path));
    const materialized = await materializedMembers(manifest);
    const entries = Object.entries(materialized.files).map(([name, path]) => ({ name, data: readFileSync(path), stored: true }));
    materialized.cleanup();
    const { buildZip, zipResponse } = await import("./zipHelpers.ts");
    return zipResponse(buildZip(entries), zipDownloadName(String(row.file_name)));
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

export async function handleMoreRoutes(request: Request): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();
  const db = getDb();
  const parts = path.slice("/api/v1/".length).split("/").filter(Boolean);

  if (path === "/api/v1/submissions/j-track" && method === "GET") {
    const user = requireUser(db, request);
    requireParticipant(user);
    const row = db.query("SELECT * FROM submissions WHERE event_id = ? AND user_id = ? AND track = 'j'").get(currentEventId(db), user.id) as Record<string, unknown> | null;
    return json({ submission: row ? serializeSubmission(db, row) : null });
  }
  if (path === "/api/v1/submissions/j-track" && method === "DELETE") {
    const user = requireUser(db, request);
    requireParticipant(user);
    if (!can(getPhaseStatus(db), "submission")) throw new ApiError(409, "投稿尚未开放");
    const row = db.query("SELECT * FROM submissions WHERE event_id = ? AND user_id = ? AND track = 'j'").get(currentEventId(db), user.id) as Record<string, unknown> | null;
    if (row) db.query("DELETE FROM submissions WHERE id = ?").run(row.id);
    return json({ message: "J 投稿已删除" });
  }
  if (parts[0] === "submissions" && parts[1] && parts[2] === "track" && method === "PATCH") {
    const user = requireUser(db, request);
    requireParticipant(user);
    if (!can(getPhaseStatus(db), "submission")) throw new ApiError(409, "投稿尚未开放");
    const row = db.query("SELECT * FROM submissions WHERE id = ? AND user_id = ? AND event_id = ?").get(Number(parts[1]), user.id, currentEventId(db)) as Record<string, unknown> | null;
    if (!row || row.source_song_id == null) throw new ApiError(404, "投稿不存在");
    const body = await readJson(request);
    const next = normalizeTrack(body.track);
    if (next === "j") db.query("UPDATE submissions SET track = 'normal', updated_at = ? WHERE event_id = ? AND user_id = ? AND track = 'j' AND id != ?").run(utcNowSqlite(), currentEventId(db), user.id, row.id);
    db.query("UPDATE submissions SET track = ?, updated_at = ? WHERE id = ?").run(next, utcNowSqlite(), row.id);
    recordDomainEvent(db, "submission.job", { submission_id: row.id });
    return json(serializeSubmission(db, db.query("SELECT * FROM submissions WHERE id = ?").get(row.id as number) as Record<string, unknown>));
  }
  if (parts[0] === "submissions" && parts[1] && parts[2] === "download-metadata" && method === "GET") {
    const user = requireUser(db, request);
    const row = db.query("SELECT * FROM submissions WHERE id = ? AND user_id = ?").get(Number(parts[1]), user.id) as Record<string, unknown> | null;
    if (!row) throw new ApiError(404, "投稿不存在");
    return json({ download_url: `/api/v1/submissions/${row.id}/download`, file_name: zipDownloadName(String(row.file_name)), file_size: Number(row.file_size ?? 0) });
  }

  if (path === "/api/v1/admin/submissions" && method === "GET") {
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    const params = query(request);
    const limit = Math.min(Math.max(Number(params.get("limit") ?? 50), 1), 100);
    const offset = Math.max(Number(params.get("offset") ?? 0), 0);
    const eventId = currentEventId(db);
    const tracks = (params.get("tracks") ?? params.get("track") ?? "")
      .split(",")
      .map((item) => item.trim())
      .filter((item) => ["normal", "j", "exhibition"].includes(item));
    const trackFilter = tracks.length && tracks.length < 3 ? ` AND track IN (${tracks.map(() => "?").join(",")})` : "";
    const total = (db.query(`SELECT COUNT(*) AS n FROM submissions WHERE event_id = ?${trackFilter}`).get(eventId, ...tracks.slice(0, tracks.length < 3 ? tracks.length : 0)) as { n: number }).n;
    const rows = db
      .query(`SELECT * FROM submissions WHERE event_id = ?${trackFilter} ORDER BY created_at DESC LIMIT ? OFFSET ?`)
      .all(eventId, ...tracks.slice(0, tracks.length < 3 ? tracks.length : 0), limit, offset) as Array<Record<string, unknown>>;
    return json({ items: rows.map((row) => serializeSubmission(db, row, true)), total, limit, offset });
  }
  if (parts[0] === "admin" && parts[1] === "submissions" && parts[2] && parts[3] === "upload-intents" && method === "POST") {
    const user = requireUser(db, request);
    requireRoles(user, ["admin", "pool_editor"]);
    const row = db.query("SELECT * FROM submissions WHERE id = ? AND event_id = ?").get(Number(parts[2]), currentEventId(db)) as Record<string, unknown> | null;
    if (!row) throw new ApiError(404, "投稿不存在");
    const body = await readJson(request);
    const fileName = requireString(body, "file_name", 1, 255);
    const fileSize = requireInt(body, "file_size");
    const contentType = typeof body.content_type === "string" ? body.content_type : "application/octet-stream";
    const id = crypto.randomUUID().replaceAll("-", "");
    const objectKey = `events/${row.event_id}/uploads/${id}/${fileName}`;
    const expires = new Date(Date.now() + getSettings().uploadIntentTtlSeconds * 1000).toISOString().replace("T", " ").replace("Z", "");
    const now = utcNowSqlite();
    db.query(
      `INSERT INTO submission_upload_intents (id, event_id, user_id, source_song_id, replace_submission_id, track, file_name, file_size, content_type, object_key, acknowledge_ban_warning, is_admin, status, error_message, expires_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 'pending', '', ?, ?, ?)`,
    ).run(id, row.event_id, user.id, row.source_song_id, row.id, row.track, fileName, fileSize, contentType, objectKey, expires, now, now);
    return json({ id, upload_url: await getObjectStore().createUploadUrl(id, contentType, objectKey), method: "PUT", headers: { "Content-Type": contentType }, expires_at: expires });
  }
  if (parts[0] === "admin" && parts[1] === "submissions" && parts[2] === "upload-intents" && parts[3] && parts[4] === "complete" && method === "POST") {
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    const intent = db.query("SELECT * FROM submission_upload_intents WHERE id = ? AND is_admin = 1").get(parts[3]) as Record<string, unknown> | null;
    if (!intent) throw new ApiError(404, "上传意图不存在");
    return json(serializeProcessingJob(db, enqueueUploadJob(db, intent), true));
  }
  if (parts[0] === "admin" && parts[1] === "submissions" && parts[2] === "upload-intents" && parts[3] && parts[4] === "status" && method === "GET") {
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    const job = db.query("SELECT * FROM submission_processing_jobs WHERE upload_intent_id = ?").get(parts[3]) as Record<string, unknown> | null;
    if (!job) throw new ApiError(404, "处理任务不存在");
    return json(serializeProcessingJob(db, job, true));
  }
  if (path === "/api/v1/admin/submissions/processing-jobs" && method === "GET") {
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    const jobs = db.query("SELECT * FROM submission_processing_jobs ORDER BY created_at DESC LIMIT 200").all() as Array<Record<string, unknown>>;
    return json(jobs.map((job) => serializeProcessingJob(db, job, true)));
  }
  if (parts[0] === "admin" && parts[1] === "submissions" && parts[2] === "upload-intents" && parts[3] && method === "DELETE") {
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    db.query("UPDATE submission_upload_intents SET status='cancelled', updated_at=? WHERE id=?").run(utcNowSqlite(), parts[3]);
    return empty(204);
  }
  if (parts[0] === "admin" && parts[1] === "submissions" && parts[2] && parts[3] === "preview" && parts[4] === "rebuild" && method === "POST") {
    requireRoles(requireUser(db, request), ["admin"]);
    const row = db.query("SELECT * FROM submissions WHERE id = ? AND event_id = ?").get(Number(parts[2]), currentEventId(db)) as Record<string, unknown> | null;
    if (!row) throw new ApiError(404, "投稿不存在");
    const bundle = await ensurePreviewBundle(db, {
      eventId: currentEventId(db),
      sourceType: "submission",
      sourceId: Number(row.id),
      sourceStoragePath: String(row.storage_path),
      force: true,
    });
    return json(manifestPayload(db, bundle, `${url.protocol}//${url.host}`), 200, { "cache-control": "private, no-store" });
  }
  if (parts[0] === "admin" && parts[1] === "submissions" && parts[2] && parts[3] === "resources" && parts[4] === "rebuild" && method === "POST") {
    const user = requireUser(db, request);
    requireRoles(user, ["admin", "pool_editor"]);
    const row = db.query("SELECT * FROM submissions WHERE id = ? AND event_id = ?").get(Number(parts[2]), currentEventId(db)) as Record<string, unknown> | null;
    if (!row) throw new ApiError(404, "投稿不存在");
    const id = crypto.randomUUID().replaceAll("-", "");
    const now = utcNowSqlite();
    db.query(
      `INSERT INTO submission_processing_jobs (id, event_id, user_id, upload_intent_id, job_type, status, stage, attempts, source_song_id, replace_submission_id, result_submission_id, source_storage_path, source_version, error_code, error_message, stage_timings_json, created_at, updated_at)
       VALUES (?, ?, ?, NULL, 'resources_rebuild', 'queued', 'uploaded', 0, ?, ?, ?, ?, '', '', '', '{}', ?, ?)`,
    ).run(id, row.event_id, user.id, row.source_song_id, row.id, row.id, row.storage_path, now, now);
    return json(serializeProcessingJob(db, db.query("SELECT * FROM submission_processing_jobs WHERE id = ?").get(id) as Record<string, unknown>, true));
  }
  if (path === "/api/v1/admin/submissions/batch-delete" && method === "POST") {
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    const body = await readJson(request);
    const ids = Array.isArray(body.ids) ? [...new Set(body.ids.map(Number))] : [];
    const rows = ids.map((id) => db.query("SELECT * FROM submissions WHERE id = ? AND event_id = ?").get(id, currentEventId(db)) as Record<string, unknown> | null);
    const missing = ids.filter((id, index) => !rows[index]);
    if (missing.length) throw new ApiError(404, `投稿不存在：${missing.join(", ")}`);
    for (const row of rows) {
      if (!row) continue;
      await enqueueChartStorageDeletion(db, String(row.storage_path), row.public_storage_path ? String(row.public_storage_path) : null);
      db.query("DELETE FROM submissions WHERE id = ?").run(row.id);
    }
    return json({ deleted: ids.length, message: `已删除 ${ids.length} 份投稿` });
  }
  if (parts[0] === "admin" && parts[1] === "submissions" && parts[2] && method === "DELETE") {
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    const row = db.query("SELECT * FROM submissions WHERE id = ? AND event_id = ?").get(Number(parts[2]), currentEventId(db)) as Record<string, unknown> | null;
    if (!row) throw new ApiError(404, "投稿不存在");
    await enqueueChartStorageDeletion(db, String(row.storage_path), row.public_storage_path ? String(row.public_storage_path) : null);
    db.query("DELETE FROM submissions WHERE id = ?").run(row.id);
    return json({ message: "投稿已删除" });
  }
  if (path === "/api/v1/admin/submissions/download.zip" && method === "GET") {
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    const ids = parseCsvIds(query(request).get("ids"), { required: true, maxItems: 100, emptyDetail: "请至少选择一份投稿", limitDetail: "一次最多选择 100 份投稿" })!;
    const charts = ids
      .map((id) => db.query("SELECT * FROM submissions WHERE id = ? AND event_id = ?").get(id, currentEventId(db)) as Record<string, unknown> | null)
      .filter((row): row is Record<string, unknown> => Boolean(row))
      .map((row) => ({ ...row, title: row.file_name, storage_path: row.storage_path }));
    return chartZip(db, charts, ids.filter((id) => !charts.some((row) => Number((row as Record<string, unknown>).id) === id)), "submissions.zip");
  }
  if (path === "/api/v1/admin/submissions/download-metadata" && method === "GET") {
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    const ids = parseCsvIds(query(request).get("ids"), { required: true, maxItems: 100, emptyDetail: "请至少选择一份投稿", limitDetail: "一次最多选择 100 份投稿" })!;
    return json({ download_url: `/api/v1/admin/submissions/download.zip?ids=${ids.join(",")}`, file_name: "submissions.zip", file_size: 0 });
  }
  if (parts[0] === "admin" && parts[1] === "submissions" && parts[2] && parts[3] === "download" && method === "GET") {
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    const row = db.query("SELECT * FROM submissions WHERE id = ? AND event_id = ?").get(Number(parts[2]), currentEventId(db)) as Record<string, unknown> | null;
    if (!row) throw new ApiError(404, "投稿不存在");
    return downloadSubmission(row);
  }
  if (parts[0] === "admin" && parts[1] === "submissions" && parts[2] && parts[3] === "download-metadata" && method === "GET") {
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    const row = db.query("SELECT * FROM submissions WHERE id = ? AND event_id = ?").get(Number(parts[2]), currentEventId(db)) as Record<string, unknown> | null;
    if (!row) throw new ApiError(404, "投稿不存在");
    return json({ download_url: `/api/v1/admin/submissions/${row.id}/download`, file_name: zipDownloadName(String(row.file_name)), file_size: Number(row.file_size ?? 0) });
  }
  if (parts[0] === "admin" && parts[1] === "submissions" && parts[2] && parts[3] === "preview" && parts[4] === "rebuild" && method === "POST") {
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    const row = db.query("SELECT * FROM submissions WHERE id = ? AND event_id = ?").get(Number(parts[2]), currentEventId(db)) as Record<string, unknown> | null;
    if (!row) throw new ApiError(404, "投稿不存在");
    const bundle = await ensurePreviewBundle(db, { eventId: currentEventId(db), sourceType: "submission", sourceId: Number(row.id), sourceStoragePath: String(row.storage_path), force: true });
    return json(manifestPayload(db, bundle, `${url.protocol}//${url.host}`));
  }

  if (path === "/api/v1/guess-archive/charts/download.zip" && method === "GET") {
    const ids = parseCsvIds(query(request).get("ids"), { required: true, maxItems: 100, emptyDetail: "请至少选择一张谱面", limitDetail: "一次最多选择 100 张谱面" })!;
    const charts = ids
      .map((id) => db.query("SELECT guess_charts.* FROM guess_charts JOIN events ON events.id = guess_charts.event_id WHERE guess_charts.id = ? AND events.is_current = 0").get(id) as Record<string, unknown> | null)
      .filter((row): row is Record<string, unknown> => Boolean(row));
    return chartZip(db, charts, ids.filter((id) => !charts.some((chart) => Number(chart.id) === id)), "archive-charts.zip");
  }
  if (path === "/api/v1/guess-archive/charts/download-metadata" && method === "GET") {
    const ids = parseCsvIds(query(request).get("ids"), { required: true, maxItems: 100, emptyDetail: "请至少选择一张谱面", limitDetail: "一次最多选择 100 张谱面" })!;
    return json({ download_url: `/api/v1/guess-archive/charts/download.zip?ids=${ids.join(",")}`, file_name: "archive-charts.zip", file_size: 0 });
  }
  if (parts[0] === "guess-archive" && parts[1] === "charts" && parts[2] && parts[3] === "cover-thumb" && method === "GET") {
    const chart = db.query("SELECT * FROM guess_charts WHERE id = ?").get(Number(parts[2])) as Record<string, unknown> | null;
    if (!chart?.cover_path) throw new ApiError(404, "谱面封面不存在");
    const file = resolve(getSettings().assetsDir, "guess-covers", basename(String(chart.cover_path)));
    const thumb = await ensureCoverThumbnail(file);
    return fileResponse(thumb || file, { "cache-control": "public, max-age=31536000, immutable" });
  }
  if (parts[0] === "guess-archive" && parts[1] === "charts" && parts[2] && parts[3] === "download" && method === "GET") {
    const chart = db.query("SELECT guess_charts.* FROM guess_charts JOIN events ON events.id = guess_charts.event_id WHERE guess_charts.id = ? AND events.is_current = 0").get(Number(parts[2])) as Record<string, unknown> | null;
    if (!chart) throw new ApiError(404, "谱面不存在");
    return chartZip(db, [chart], [], zipDownloadName(String(chart.title), "chart.zip"));
  }
  if (parts[0] === "guess-archive" && parts[1] === "charts" && parts[2] && parts[3] === "download-metadata" && method === "GET") {
    return json({ download_url: `/api/v1/guess-archive/charts/${parts[2]}/download`, file_name: "chart.zip", file_size: 0 });
  }
  if (parts[0] === "guess-archive" && parts[1] === "charts" && parts[2] && parts[3] === "preview-manifest" && method === "GET") {
    const chart = db.query("SELECT guess_charts.* FROM guess_charts JOIN events ON events.id = guess_charts.event_id WHERE guess_charts.id = ? AND events.is_current = 0").get(Number(parts[2])) as Record<string, unknown> | null;
    if (!chart || chart.source_submission_id == null) throw new ApiError(404, "谱面不存在");
    const sourceType = chart.source_submission_type === "admin" ? "admin_archive" : "submission";
    const source =
      sourceType === "admin_archive"
        ? (db.query("SELECT * FROM admin_guess_archives WHERE id = ?").get(chart.source_submission_id as number) as Record<string, unknown> | null)
        : (db.query("SELECT * FROM submissions WHERE id = ?").get(chart.source_submission_id as number) as Record<string, unknown> | null);
    if (!source) throw new ApiError(404, "谱面不存在");
    const bundle = await ensurePreviewBundle(db, { eventId: Number(chart.event_id), sourceType, sourceId: Number(source.id), sourceStoragePath: String(source.storage_path) });
    return json(manifestPayload(db, bundle, `${url.protocol}//${url.host}`, Number(chart.source_level_slot)), 200, { "cache-control": "private, no-store" });
  }

  if (path === "/api/v1/admin/guess-game/charts/import" && method === "POST") {
    const user = requireUser(db, request);
    requireRoles(user, ["admin", "pool_editor"]);
    const upload = await readUpload(request);
    const eventId = currentEventId(db);
    const dir = mkdtempSync(join(tmpdir(), "zppz-admin-import-"));
    const archivePath = join(dir, upload.fileName);
    writeFileSync(archivePath, upload.bytes);
    try {
      const prepared = await prepareArchive(archivePath, join(dir, "assets"));
      const now = utcNowSqlite();
      db.query("INSERT INTO admin_guess_archives (event_id, uploaded_by_id, file_name, storage_path, file_size, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        eventId,
        user.id,
        upload.fileName,
        archivePath,
        upload.bytes.length,
        now,
        now,
      );
      const archive = db.query("SELECT * FROM admin_guess_archives WHERE event_id = ? ORDER BY id DESC LIMIT 1").get(eventId) as Record<string, unknown>;
      const storagePath = await storePreparedChart({ eventId, sourceKind: "admin", sourceId: Number(archive.id), originalFileName: upload.fileName, prepared });
      db.query("UPDATE admin_guess_archives SET storage_path = ?, updated_at = ? WHERE id = ?").run(storagePath, now, archive.id);
      syncParsedSource(db, eventId, "admin", Number(archive.id), storagePath, prepared.parsed);
      const charts = db.query("SELECT * FROM guess_charts WHERE event_id = ? AND source_submission_type = 'admin' AND source_submission_id = ?").all(eventId, archive.id) as Array<Record<string, unknown>>;
      return json({ archive_id: archive.id, charts: charts.map((chart) => serializeChart(db, chart, null, true)) });
    } catch (error) {
      if (error instanceof ArchiveParseError) throw new ApiError(400, error.message);
      throw error;
    }
  }
  if (path === "/api/v1/admin/guess-game/charts/batch-delete" && method === "POST") {
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    const body = await readJson(request);
    const ids = Array.isArray(body.ids) ? [...new Set(body.ids.map(Number))] : [];
    const charts = ids.map((id) => db.query("SELECT * FROM guess_charts WHERE id = ? AND event_id = ?").get(id, currentEventId(db)) as Record<string, unknown> | null);
    const missing = ids.filter((id, index) => !charts[index]);
    if (missing.length) throw new ApiError(404, `谱面不存在：${missing.join(", ")}`);
    for (const chart of charts) if (chart) db.query("DELETE FROM guess_charts WHERE id = ?").run(chart.id);
    recordDomainEvent(db, "guess.state", { event_id: currentEventId(db) });
    return json({ deleted: ids.length, message: `已删除 ${ids.length} 张谱面` });
  }
  if (parts[0] === "admin" && parts[1] === "guess-game" && parts[2] === "charts" && parts[3] && method === "PUT") {
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    const chart = db.query("SELECT * FROM guess_charts WHERE id = ? AND event_id = ?").get(Number(parts[3]), currentEventId(db)) as Record<string, unknown> | null;
    if (!chart) throw new ApiError(404, "谱面不存在");
    const body = await readJson(request);
    db.query("UPDATE guess_charts SET title=?, author=?, designer=?, level=?, updated_at=? WHERE id=?").run(
      String(body.title ?? chart.title),
      String(body.author ?? chart.author),
      String(body.designer ?? chart.designer),
      String(body.level ?? chart.level),
      utcNowSqlite(),
      chart.id,
    );
    recordDomainEvent(db, "guess.state", { chart_id: chart.id });
    return json(serializeChart(db, db.query("SELECT * FROM guess_charts WHERE id = ?").get(chart.id as number) as Record<string, unknown>, null, true));
  }
  if (parts[0] === "admin" && parts[1] === "guess-game" && parts[2] === "charts" && parts[3] && method === "DELETE") {
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    const chart = db.query("SELECT * FROM guess_charts WHERE id = ? AND event_id = ?").get(Number(parts[3]), currentEventId(db));
    if (!chart) throw new ApiError(404, "谱面不存在");
    db.query("DELETE FROM guess_charts WHERE id = ?").run(Number(parts[3]));
    return json({ message: "谱面已删除" });
  }
  if (path === "/api/v1/admin/guess-game/parse-submissions" && method === "POST") {
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    return json(await rebuildEventCharts(db, currentEventId(db)));
  }
  if (path === "/api/v1/admin/guess-game/import-issues" && method === "GET") {
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    const rows = db.query("SELECT * FROM import_issues WHERE event_id = ? ORDER BY created_at DESC").all(currentEventId(db)) as Array<Record<string, unknown>>;
    return json(rows.map((row) => ({ id: row.id, source_type: row.source_type, file_name: row.file_name, issue_type: row.issue_type, message: row.message, created_at: formatNaiveJson(String(row.created_at)) })));
  }
  if (path === "/api/v1/admin/guess-game/author-candidates" && method === "GET") {
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    const eventId = currentEventId(db);
    const users = db.query("SELECT id FROM users WHERE identity = 'participant' AND is_active = 1 ORDER BY user_code ASC").all() as Array<{ id: number }>;
    const selected = new Map((db.query("SELECT * FROM guess_author_candidates WHERE event_id = ?").all(eventId) as Array<Record<string, unknown>>).map((row) => [Number(row.user_id), row]));
    return json(
      users.map((row) => {
        const user = loadUserWithRoles(db, row.id)!;
        const songCount = (db.query("SELECT COUNT(*) AS n FROM songs WHERE event_id = ? AND submitted_by_id = ?").get(eventId, row.id) as { n: number }).n;
        const current = selected.get(row.id);
        return { user: userPayload(user), song_count: songCount, selected: Boolean(current), display_id: current ? String(current.display_id || user.user_code) : user.user_code };
      }),
    );
  }
  if (path === "/api/v1/admin/guess-game/author-candidates" && method === "PUT") {
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    const body = await readJson(request);
    const rows = Array.isArray(body.rows) ? (body.rows as Array<Record<string, unknown>>) : [];
    const eventId = currentEventId(db);
    db.query("DELETE FROM guess_author_candidates WHERE event_id = ?").run(eventId);
    const now = utcNowSqlite();
    for (const row of rows) {
      db.query("INSERT INTO guess_author_candidates (event_id, user_id, display_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(eventId, Number(row.user_id), String(row.display_id ?? ""), now, now);
    }
    return json({ message: `已保存 ${rows.length} 位谱师的展示 ID`, count: rows.length });
  }
  if (path === "/api/v1/admin/guess-game/stats" && method === "GET") {
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    const params = query(request);
    return json(buildGuessStats(db, params.get("scope") ?? "all", params.get("include_details") === "true"));
  }
  if (path === "/api/v1/admin/guess-game/stats/details" && method === "GET") {
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    const params = query(request);
    const limit = Math.min(Math.max(Number(params.get("limit") ?? 50), 1), 100);
    const offset = Math.max(Number(params.get("offset") ?? 0), 0);
    return json(buildGuessDetails(db, params.get("scope") ?? "all", limit, offset));
  }

  if (path === "/api/v1/admin/song-pool/batch-delete" && method === "POST") {
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    const body = await readJson(request);
    const ids = Array.isArray(body.ids) ? [...new Set(body.ids.map(Number))] : [];
    const songs = ids.map((id) => db.query("SELECT * FROM songs WHERE id = ? AND event_id = ?").get(id, currentEventId(db)) as Record<string, unknown> | null);
    const missing = ids.filter((id, index) => !songs[index]);
    if (missing.length) throw new ApiError(404, `曲目不存在：${missing.join(", ")}`);
    const linked = ids.filter((id) => db.query("SELECT id FROM submissions WHERE source_song_id = ?").get(id));
    if (linked.length) throw new ApiError(409, "以下曲目已有投稿，整批未删除");
    for (const id of ids) db.query("DELETE FROM songs WHERE id = ?").run(id);
    return json({ deleted: ids.length, message: `已删除 ${ids.length} 首曲目` });
  }
  if (parts[0] === "admin" && parts[1] === "song-pool" && parts[2] && method === "PUT") {
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    const song = db.query("SELECT * FROM songs WHERE id = ? AND event_id = ?").get(Number(parts[2]), currentEventId(db)) as Record<string, unknown> | null;
    if (!song) throw new ApiError(404, "曲目不存在");
    const body = await readJson(request);
    const songName = requireString(body, "song_name", 1, 200).trim();
    const artist = requireString(body, "artist", 1, 100).trim();
    enforceSongAllowed(db, songName, artist, Boolean(body.acknowledge_ban_warning));
    db.query("UPDATE songs SET song_name=?, artist=?, song_type=?, remark=?, updated_at=? WHERE id=?").run(songName, artist, String(body.song_type ?? song.song_type), String(body.remark ?? ""), utcNowSqlite(), song.id);
    return json(serializeSong(db, db.query("SELECT * FROM songs WHERE id = ?").get(song.id as number) as Record<string, unknown>, true));
  }
  if (parts[0] === "admin" && parts[1] === "song-pool" && parts[2] && method === "DELETE") {
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    const song = db.query("SELECT * FROM songs WHERE id = ? AND event_id = ?").get(Number(parts[2]), currentEventId(db)) as Record<string, unknown> | null;
    if (!song) throw new ApiError(404, "曲目不存在");
    if (db.query("SELECT id FROM submissions WHERE source_song_id = ?").get(song.id)) throw new ApiError(409, "该曲目已有投稿，不能删除");
    db.query("DELETE FROM songs WHERE id = ?").run(song.id);
    return json({ message: "曲目已删除" });
  }
  if (path === "/api/v1/admin/song-pool/export.csv" && method === "GET") {
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    const songs = db.query("SELECT * FROM songs WHERE event_id = ? ORDER BY id").all(currentEventId(db)) as Array<Record<string, unknown>>;
    const lines = ["曲目ID,曲名,曲师,备注,分类(A=Pop+术力口,B=通常意义音游核,C=小众宝藏乐曲)", ...songs.map((song) => [song.id, song.song_name, song.artist, song.remark, song.song_type].map(csvEscape).join(","))];
    return new Response(`\uFEFF${lines.join("\n")}\n`, { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": "attachment; filename=song-pool.csv" } });
  }
  if (path === "/api/v1/admin/song-pool/import.csv" && method === "POST") {
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    const upload = await readUpload(request);
    const parsed = parseCsv(upload.bytes.toString("utf8"));
    if (!parsed.headers.length) throw new ApiError(400, "CSV 缺少表头");
    if (!parsed.rows.length) throw new ApiError(400, "CSV 中没有曲目数据");
    const idHeader = findHeader(parsed.headers, ["曲目ID", "id", "ID"])!;
    const nameHeader = findHeader(parsed.headers, ["曲名", "song_name", "songName"])!;
    const artistHeader = findHeader(parsed.headers, ["曲师", "artist"])!;
    const remarkHeader = findHeader(parsed.headers, ["备注", "remark"], false);
    const typeHeader = findHeader(parsed.headers, ["分类(A=Pop+术力口,B=通常意义音游核,C=小众宝藏乐曲)", "分类", "song_type", "songType", "type"], false);
    let updated = 0;
    for (const [index, row] of parsed.rows.entries()) {
      const songId = Number(row[idHeader]);
      if (!Number.isInteger(songId)) throw new ApiError(400, `第 ${index + 2} 行曲目ID无效`);
      const song = db.query("SELECT * FROM songs WHERE id = ? AND event_id = ?").get(songId, currentEventId(db)) as Record<string, unknown> | null;
      if (!song) throw new ApiError(404, `第 ${index + 2} 行曲目不存在`);
      const name = row[nameHeader] ?? "";
      const artist = row[artistHeader] ?? "";
      if (!name || !artist) throw new ApiError(400, `第 ${index + 2} 行曲名和曲师不能为空`);
      const songType = typeHeader ? (row[typeHeader] ?? "").toUpperCase() : String(song.song_type);
      if (songType && !["A", "B", "C"].includes(songType)) throw new ApiError(400, `第 ${index + 2} 行分类必须为 A、B 或 C`);
      db.query("UPDATE songs SET song_name=?, artist=?, remark=?, song_type=?, updated_at=? WHERE id=?").run(name, artist, remarkHeader ? row[remarkHeader] ?? "" : song.remark, songType || song.song_type, utcNowSqlite(), songId);
      updated += 1;
    }
    return json({ updated, message: `已更新 ${updated} 首曲目` });
  }

  if (path === "/api/v1/admin/metrics" && method === "GET") {
    const token = getSettings().metricsToken;
    const presented = (request.headers.get("authorization") ?? "").toLowerCase().startsWith("bearer ") ? (request.headers.get("authorization") ?? "").slice(7).trim() : "";
    if (!(token && presented && presented.length === token.length && timingSafeEqual(Buffer.from(presented), Buffer.from(token)))) {
      const user = optionalUser(db, request);
      if (!user) throw new ApiError(401, "请先登录");
      if (!hasAdminAccess(user)) throw new ApiError(403, "没有权限执行此操作");
    }
    return new Response(metricsText(db), { headers: { "content-type": "text/plain; version=0.0.4; charset=utf-8", "cache-control": "no-store" } });
  }

  void mkdirSync;
  void createHash;
  return null;
}
