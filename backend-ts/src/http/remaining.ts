import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, extname, resolve } from "node:path";
import { ApiError } from "../core/errors.ts";
import { hashPassword } from "../core/password.ts";
import { hasAdminAccess, hasRole, isOwner, publicUserPayload, SONG_POOL_IDENTITIES, USER_IDENTITIES, userPayload } from "../core/roles.ts";
import { cookieHeader, ensureRoles, loadUserWithRoles, optionalUser, requireUser, setUserRoles } from "../core/session.ts";
import { formatNaiveJson, utcNowSqlite } from "../core/time.ts";
import { phaseSchedule } from "./helpers.ts";
import { getSettings } from "../core/config.ts";
import { getDb } from "../db/client.ts";
import { can, getPhaseStatus, PHASES } from "../modules/events/phasePolicy.ts";
import { recordDomainEvent } from "../modules/realtime/outbox.ts";
import { checkSong, createBanImport, enforceQueryRateLimit, enforceSongAllowed, normalizeText, publishBanImport, searchBanEntries, serializeImport, serializePreview } from "../modules/banlist/service.ts";
import { drawForUser, ensureGlobalDraw, getDrawResults, runDraw } from "../modules/draw/service.ts";
import { mySwapPayload, rollForUser, swapAudit } from "../modules/swap/service.ts";
import { eventStreamResponse } from "../modules/realtime/stream.ts";
import { enqueueUploadJob, serializeProcessingJob } from "../modules/submissions/processing.ts";
import { getObjectStore } from "../modules/storage/objectStorage.ts";
import { buildZip, fileDownloadResponse, parseCsvIds, zipDownloadSafe, zipResponse } from "./zipHelpers.ts";
import { ensureCoverThumbnail } from "../modules/assets/sync.ts";
import { ensurePreviewBundle, manifestPayload } from "../modules/preview/service.ts";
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
import {
  currentEventId,
  empty,
  eventRead,
  fileResponse,
  json,
  latestFile,
  query,
  readJson,
  requireInt,
  requireRoles,
  requireString,
  serializeSong,
  serializeSubmission,
} from "./helpers.ts";
import { isExtractedStorage, loadManifest, materializedMembers, needsGeneratedOriginalZip, zipDownloadName } from "../modules/storage/chartStorage.ts";
import { buildPublicPackage } from "../modules/guessGame/importer.ts";
import { handleMoreRoutes } from "./moreRoutes.ts";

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

function loveBucket(level: string, override?: unknown): "below_14" | "at_least_14" {
  if (override === "below_14" || override === "at_least_14") return override;
  const match = String(level ?? "").normalize("NFKC").match(/\d+(?:\.\d+)?/);
  if (!match) return "at_least_14";
  return Number(match[0]) < 14 ? "below_14" : "at_least_14";
}

export function chartVisible(chart: Record<string, unknown>, publicOnly: boolean): boolean {
  if (!publicOnly) return true;
  return ["admin", "j", "exhibition"].includes(String(chart.source_submission_type));
}

export function serializeChart(db: ReturnType<typeof getDb>, chart: Record<string, unknown>, userId: number | null, includePrivate = false) {
  const votes = db.query("SELECT vote_type, COUNT(*) AS n FROM guess_votes WHERE chart_id = ? GROUP BY vote_type").all(chart.id as number) as Array<{
    vote_type: string;
    n: number;
  }>;
  const counts = { love: 0, funny: 0 };
  for (const row of votes) counts[row.vote_type as "love" | "funny"] = row.n;
  const myVotes = userId
    ? (db.query("SELECT vote_type FROM guess_votes WHERE chart_id = ? AND user_id = ?").all(chart.id as number, userId) as Array<{ vote_type: string }>).map(
        (row) => row.vote_type,
      )
    : [];
  const duration =
    chart.source_submission_id && ["normal", "j", "exhibition"].includes(String(chart.source_submission_type))
      ? ((db.query("SELECT track_duration_seconds FROM submissions WHERE id = ?").get(chart.source_submission_id as number) as { track_duration_seconds: number | null } | null)
          ?.track_duration_seconds ?? null)
      : null;
  const coverStem = chart.cover_path ? basename(String(chart.cover_path)).replace(/\.[^.]+$/, "") : "";
  const payload: Record<string, unknown> = {
    id: chart.id,
    title: chart.title,
    author: chart.author,
    level: chart.level,
    lane: chart.lane,
    guess_group_key: chart.guess_group_key,
    source_submission_type: chart.source_submission_type,
    source_level_slot: chart.source_level_slot,
    cover_path: chart.cover_path ? `/api/v1/guess-game/charts/${chart.id}/cover?v=${coverStem}` : "",
    cover_thumb_path: chart.cover_path ? `/api/v1/guess-game/charts/${chart.id}/cover-thumb?v=${coverStem}` : "",
    is_self_selected: Boolean(chart.is_self_selected),
    track_duration_seconds: duration,
    is_long_track: Boolean(duration != null && Number(duration) > 240),
    plays: chart.plays,
    created_at: formatNaiveJson(String(chart.created_at)),
    love_votes: counts.love,
    funny_votes: counts.funny,
    my_votes: myVotes,
    love_vote_bucket: loveBucket(String(chart.level), chart.love_vote_bucket_override),
  };
  if (includePrivate) {
    payload.designer = chart.designer;
    payload.source_submission_id = chart.source_submission_id;
    payload.storage_path = chart.storage_path;
    payload.cover_path = chart.cover_path;
    payload.love_vote_bucket_override = chart.love_vote_bucket_override;
    delete payload.cover_thumb_path;
  }
  return payload;
}

export async function chartZip(db: ReturnType<typeof getDb>, charts: Array<Record<string, unknown>>, missing: number[], fileName: string) {
  const entries = [];
  for (const chart of charts) {
    const storage = String(chart.storage_path || "");
    if (isExtractedStorage(storage)) {
      const manifest = await loadManifest(storage);
      const materialized = await materializedMembers(manifest);
      const files: Record<string, string> = {};
      for (const [output, member] of manifest.publicFiles) if (materialized.files[member]) files[output] = materialized.files[member]!;
      const tmp = resolve(getSettings().dataDir, "tmp", `${chart.id}.zip`);
      await buildPublicPackage(tmp, files);
      entries.push({ name: `${chart.id}-${chart.title}.zip`.replace(/[\\/:*?"<>|]/g, "_"), data: readFileSync(tmp), stored: true });
      materialized.cleanup();
    } else if (storage) {
      try {
        entries.push({ name: `${chart.id}.zip`, data: await getObjectStore().getBytes(storage), stored: true });
      } catch {
        missing.push(Number(chart.id));
      }
    }
  }
  if (missing.length) entries.push({ name: "_下载报告.txt", data: Buffer.from(`缺少谱面：${missing.join(", ")}`), stored: false });
  return zipResponse(buildZip(entries), fileName);
}

export async function handleRemaining(request: Request): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;
  if (!path.startsWith("/api/v1/")) return null;
  const method = request.method.toUpperCase();
  const db = getDb();
  const parts = path.slice("/api/v1/".length).split("/").filter(Boolean);

  if (path === "/api/v1/events" && method === "GET") {
    const after = query(request).get("after");
    return eventStreamResponse(request, after == null ? null : Number(after));
  }

  // Assets
  if (path === "/api/v1/assets/rule/download" && method === "GET") {
    const file = latestFile("rules", new Set([".pdf"]));
    if (!file) throw new ApiError(404, "暂无规则文件");
    return fileResponse(file, { "cache-control": "no-cache", "content-encoding": "identity", "content-disposition": `attachment; filename="${basename(file)}"` }, "application/pdf");
  }
  if (path === "/api/v1/assets/rule/view" && method === "GET") {
    const file = latestFile("rules", new Set([".pdf"]));
    if (!file) throw new ApiError(404, "暂无规则文件");
    return fileResponse(file, { "cache-control": "no-cache", "content-encoding": "identity" }, "application/pdf");
  }
  if (path === "/api/v1/assets/banlist" && method === "GET") {
    const file = latestFile("banlists", new Set([".xlsx", ".xls", ".csv"]));
    return json({ available: Boolean(file), file_name: file ? basename(file) : "", url: file ? "/api/v1/assets/banlist/download" : "" });
  }
  if (path === "/api/v1/assets/banlist/download" && method === "GET") {
    const file = latestFile("banlists", new Set([".xlsx", ".xls", ".csv"]));
    if (!file) throw new ApiError(404, "暂无 banlist 文件");
    return fileResponse(file, { "cache-control": "public, max-age=300", "content-encoding": "identity", "content-disposition": `attachment; filename="${basename(file)}"` });
  }
  if (parts[0] === "assets" && parts[1] === "backgrounds" && parts[2] && method === "GET") {
    const file = resolve(getSettings().assetsDir, "backgrounds", basename(parts[2]));
    if (!existsSync(file)) throw new ApiError(404, "背景不存在");
    return fileResponse(file, { "cache-control": "public, max-age=31536000, immutable", "content-encoding": "identity" });
  }
  if (parts[0] === "assets" && parts[1] === "guess-covers" && parts[2] && method === "GET") {
    const safe = basename(parts[2]);
    const file = resolve(getSettings().assetsDir, "guess-covers", safe);
    if (safe !== parts[2] || !existsSync(file)) throw new ApiError(404, "猜谱封面不存在");
    return fileResponse(file, { "cache-control": "public, max-age=31536000, immutable", "content-encoding": "identity" });
  }

  // Song pool writes
  if (path === "/api/v1/song-pool/me" && method === "POST") {
    const user = requireUser(db, request);
    if (!SONG_POOL_IDENTITIES.has(user.identity)) throw new ApiError(403, "访客身份不参与曲池投曲");
    if (!can(getPhaseStatus(db), "song_pool_edit")) throw new ApiError(409, "当前阶段不能提交曲池");
    const eventId = currentEventId(db);
    const settings = db.query("SELECT * FROM event_settings WHERE event_id = ?").get(eventId) as Record<string, number>;
    const limit = user.identity === "participant" ? settings.participant_song_limit : settings.audience_song_limit;
    const count = (db.query("SELECT COUNT(*) AS n FROM songs WHERE event_id = ? AND submitted_by_id = ?").get(eventId, user.id) as { n: number }).n;
    if (count >= Number(limit)) throw new ApiError(400, `当前身份最多可提交 ${limit} 首曲目`);
    const body = await readJson(request);
    const songName = requireString(body, "song_name", 1, 200).trim();
    const artist = requireString(body, "artist", 1, 100).trim();
    const songType = requireString(body, "song_type", 1, 1).toUpperCase();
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
    recordDomainEvent(db, "contest.updated", { event_id: eventId });
    return json(serializeSong(db, song));
  }
  if (parts[0] === "song-pool" && parts[1] === "me" && parts[2] && method === "PUT") {
    const user = requireUser(db, request);
    if (!SONG_POOL_IDENTITIES.has(user.identity)) throw new ApiError(403, "访客身份不参与曲池投曲");
    if (!can(getPhaseStatus(db), "song_pool_edit")) throw new ApiError(409, "当前阶段不能修改曲池");
    const song = db.query("SELECT * FROM songs WHERE id = ? AND submitted_by_id = ?").get(Number(parts[2]), user.id) as Record<string, unknown> | null;
    if (!song) throw new ApiError(404, "曲目不存在");
    const body = await readJson(request);
    enforceSongAllowed(db, requireString(body, "song_name", 1, 200), requireString(body, "artist", 1, 100), Boolean(body.acknowledge_ban_warning));
    db.query("UPDATE songs SET song_name=?, artist=?, song_type=?, remark=?, updated_at=? WHERE id=?").run(
      String(body.song_name).trim(),
      String(body.artist).trim(),
      String(body.song_type).toUpperCase(),
      String(body.remark ?? ""),
      utcNowSqlite(),
      song.id,
    );
    return json(serializeSong(db, db.query("SELECT * FROM songs WHERE id = ?").get(song.id as number) as Record<string, unknown>));
  }
  if (parts[0] === "song-pool" && parts[1] === "me" && parts[2] && method === "DELETE") {
    const user = requireUser(db, request);
    if (!can(getPhaseStatus(db), "song_pool_edit")) throw new ApiError(409, "当前阶段不能删除曲池曲目");
    const song = db.query("SELECT * FROM songs WHERE id = ? AND submitted_by_id = ?").get(Number(parts[2]), user.id) as Record<string, unknown> | null;
    if (!song) throw new ApiError(404, "曲目不存在");
    if (db.query("SELECT id FROM submissions WHERE source_song_id = ? LIMIT 1").get(song.id as number)) throw new ApiError(409, "该曲目已有投稿，不能删除");
    db.query("DELETE FROM songs WHERE id = ?").run(song.id);
    return json({ message: "曲目已删除" });
  }

  // Draw
  if (path === "/api/v1/draw/me" && method === "POST") drawForUser();
  if (path === "/api/v1/admin/draw" && method === "POST") {
    requireRoles(requireUser(db, request), ["admin"]);
    return json(
      runDraw(db, true).map((row) => {
        const user = loadUserWithRoles(db, Number(row.assigned_to_id))!;
        const song = db.query("SELECT * FROM songs WHERE id = ?").get(row.song_id as number) as Record<string, unknown>;
        return { id: row.id, assigned_to: userPayload(user), song: serializeSong(db, song, true), status: row.status, draw_kind: row.draw_kind, replaces_assignment_id: row.replaces_assignment_id, created_at: formatNaiveJson(String(row.created_at)) };
      }),
    );
  }
  if (path === "/api/v1/admin/draw/results" && method === "GET") {
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    return json(
      getDrawResults(db).map((row) => {
        const user = loadUserWithRoles(db, Number(row.assigned_to_id))!;
        const song = db.query("SELECT * FROM songs WHERE id = ?").get(row.song_id as number) as Record<string, unknown>;
        return { id: row.id, assigned_to: userPayload(user), song: serializeSong(db, song, true), status: row.status, draw_kind: row.draw_kind, replaces_assignment_id: row.replaces_assignment_id, created_at: formatNaiveJson(String(row.created_at)) };
      }),
    );
  }
  if (path === "/api/v1/admin/draw/stats" && method === "GET") {
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    const eventId = currentEventId(db);
    const rows = getDrawResults(db);
    const hasSubmission = Boolean(db.query("SELECT id FROM submissions WHERE event_id = ? LIMIT 1").get(eventId) || db.query("SELECT id FROM j_track_submissions WHERE event_id = ? LIMIT 1").get(eventId));
    return json({
      assignments: rows.length,
      assigned_users: new Set(rows.map((row) => row.assigned_to_id)).size,
      has_submission: hasSubmission,
      can_redraw: getPhaseStatus(db).active_phase === "submission_1" && !hasSubmission,
    });
  }

  // Banlist
  if (path === "/api/v1/banlist/check" && method === "POST") {
    const user = requireUser(db, request);
    enforceQueryRateLimit(user.id);
    const body = await readJson(request);
    return json(checkSong(db, requireString(body, "title"), requireString(body, "artist")), 200, { "cache-control": "private, max-age=15" });
  }
  if (path === "/api/v1/banlist/search" && method === "GET") {
    const user = requireUser(db, request);
    const title = query(request).get("title") ?? "";
    const artist = query(request).get("artist") ?? "";
    if (title.trim().length + artist.trim().length < 2) throw new ApiError(422, "至少输入两个字符后再搜索");
    enforceQueryRateLimit(user.id);
    return json(searchBanEntries(db, title, artist), 200, { "cache-control": "private, max-age=15" });
  }
  if (path === "/api/v1/admin/banlist" && method === "GET") {
    requireRoles(requireUser(db, request), ["admin"]);
    return json((db.query("SELECT * FROM ban_imports ORDER BY created_at DESC, id DESC").all() as Array<Record<string, unknown>>).map(serializeImport));
  }
  if (path === "/api/v1/admin/banlist/import" && method === "POST") {
    const user = requireUser(db, request);
    requireRoles(user, ["admin"]);
    const form = await request.formData();
    const file = form.get("file");
    if (!(file instanceof File) || !file.name.toLowerCase().endsWith(".xlsx")) throw new ApiError(422, "请上传 .xlsx 格式的 Ban 曲文件");
    const raw = Buffer.from(await file.arrayBuffer());
    if (raw.length > 10 * 1024 * 1024) throw new ApiError(413, "Ban 曲 Excel 文件不能超过 10 MB");
    try {
      const record = await createBanImport(db, file.name, raw, user.id);
      return json(serializePreview(db, record));
    } catch (error) {
      throw new ApiError(400, error instanceof Error ? error.message : String(error));
    }
  }
  if (parts[0] === "admin" && parts[1] === "banlist" && parts[2] && parts[3] === "preview" && method === "GET") {
    requireRoles(requireUser(db, request), ["admin"]);
    const record = db.query("SELECT * FROM ban_imports WHERE id = ?").get(Number(parts[2])) as Record<string, unknown> | null;
    if (!record) throw new ApiError(404, "Ban 曲导入版本不存在");
    return json(serializePreview(db, record));
  }
  if (parts[0] === "admin" && parts[1] === "banlist" && parts[2] && parts[3] === "publish" && method === "POST") {
    requireRoles(requireUser(db, request), ["admin"]);
    return json(serializeImport(publishBanImport(db, Number(parts[2]))));
  }
  if (path === "/api/v1/admin/banlist/aliases" && method === "POST") {
    const user = requireUser(db, request);
    requireRoles(user, ["admin"]);
    const body = await readJson(request);
    const entry = db.query("SELECT * FROM ban_entries WHERE id = ?").get(requireInt(body, "entry_id"));
    if (!entry) throw new ApiError(404, "Ban 曲记录不存在");
    const now = utcNowSqlite();
    db.query(
      "INSERT OR IGNORE INTO ban_aliases (entry_id, song_name, artist, normalized_song_name, normalized_artist, source, confirmed_by_id, confirmed_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'admin', ?, ?, ?, ?)",
    ).run(requireInt(body, "entry_id"), requireString(body, "title").trim(), requireString(body, "artist").trim(), normalizeText(String(body.title)), normalizeText(String(body.artist)), user.id, now, now, now);
    return json({ message: "Ban 曲别名已确认", entry_id: body.entry_id });
  }

  // Guess game
  if (path === "/api/v1/guess-game/charts" && method === "GET") {
    const user = optionalUser(db, request);
    const eventId = currentEventId(db);
    const publicOnly = !can(getPhaseStatus(db), "normal_submission_public");
    const rows = (db.query("SELECT * FROM guess_charts WHERE event_id = ? ORDER BY created_at DESC").all(eventId) as Array<Record<string, unknown>>).filter((row) =>
      chartVisible(row, publicOnly),
    );
    return json(rows.map((row) => serializeChart(db, row, user?.id ?? null)), 200, {
      vary: "Cookie",
      "cache-control": user ? "private, no-store" : "public, max-age=0, s-maxage=30, stale-while-revalidate=60",
    });
  }
  if (path === "/api/v1/guess-game/charts/download.zip" && method === "GET") {
    const ids = parseCsvIds(query(request).get("ids"), { required: true, maxItems: 100, emptyDetail: "请至少选择一张谱面", limitDetail: "一次最多选择 100 张谱面" })!;
    const eventId = currentEventId(db);
    const publicOnly = !can(getPhaseStatus(db), "normal_submission_public");
    const charts = ids
      .map((id) => db.query("SELECT * FROM guess_charts WHERE id = ? AND event_id = ?").get(id, eventId) as Record<string, unknown> | null)
      .filter((row): row is Record<string, unknown> => Boolean(row && chartVisible(row, publicOnly)));
    const missing = ids.filter((id) => !charts.some((chart) => Number(chart.id) === id));
    const response = await chartZip(db, charts, missing, "guess-charts.zip");
    return response;
  }
  if (path === "/api/v1/guess-game/charts/download-metadata" && method === "GET") {
    const ids = parseCsvIds(query(request).get("ids"), { required: true, maxItems: 100, emptyDetail: "请至少选择一张谱面", limitDetail: "一次最多选择 100 张谱面" })!;
    return json({
      download_url: `/api/v1/guess-game/charts/download.zip?ids=${ids.join(",")}`,
      file_name: "guess-charts.zip",
      file_size: 0,
    });
  }
  if (parts[0] === "guess-game" && parts[1] === "charts" && parts[2] && parts[3] === "cover" && method === "GET") {
    const chart = db.query("SELECT * FROM guess_charts WHERE id = ?").get(Number(parts[2])) as Record<string, unknown> | null;
    if (!chart?.cover_path) throw new ApiError(404, "谱面封面不存在");
    const file = resolve(getSettings().assetsDir, "guess-covers", basename(String(chart.cover_path)));
    if (!existsSync(file)) throw new ApiError(404, "谱面封面不存在");
    return fileResponse(file, { "cache-control": "public, max-age=31536000, immutable", "content-encoding": "identity" });
  }
  if (parts[0] === "guess-game" && parts[1] === "charts" && parts[2] && parts[3] === "cover-thumb" && method === "GET") {
    const chart = db.query("SELECT * FROM guess_charts WHERE id = ?").get(Number(parts[2])) as Record<string, unknown> | null;
    if (!chart?.cover_path) throw new ApiError(404, "谱面封面不存在");
    const file = resolve(getSettings().assetsDir, "guess-covers", basename(String(chart.cover_path)));
    if (!existsSync(file)) throw new ApiError(404, "谱面封面不存在");
    const thumb = await ensureCoverThumbnail(file);
    return fileResponse(thumb || file, { "cache-control": "public, max-age=31536000, immutable", "content-encoding": "identity" });
  }
  if (parts[0] === "guess-game" && parts[1] === "charts" && parts[2] && parts[3] === "download" && method === "GET") {
    const chart = db.query("SELECT * FROM guess_charts WHERE id = ?").get(Number(parts[2])) as Record<string, unknown> | null;
    if (!chart) throw new ApiError(404, "谱面不存在");
    return chartZip(db, [chart], [], zipDownloadName(String(chart.title), "chart.zip"));
  }
  if (parts[0] === "guess-game" && parts[1] === "charts" && parts[2] && parts[3] === "download-metadata" && method === "GET") {
    return json({ download_url: `/api/v1/guess-game/charts/${parts[2]}/download`, file_name: "chart.zip", file_size: 0 });
  }
  if (parts[0] === "guess-game" && parts[1] === "charts" && parts[2] && !parts[3] && method === "GET") {
    const user = optionalUser(db, request);
    const chart = db.query("SELECT * FROM guess_charts WHERE id = ? AND event_id = ?").get(Number(parts[2]), currentEventId(db)) as Record<string, unknown> | null;
    if (!chart || !chartVisible(chart, !can(getPhaseStatus(db), "normal_submission_public"))) throw new ApiError(404, "谱面不存在");
    db.query("UPDATE guess_charts SET plays = plays + 1 WHERE id = ?").run(chart.id);
    const fresh = db.query("SELECT * FROM guess_charts WHERE id = ?").get(chart.id as number) as Record<string, unknown>;
    return json(serializeChart(db, fresh, user?.id ?? null), 200, { "cache-control": "private, no-store" });
  }
  if (path === "/api/v1/guess-game/vote-quota" && method === "GET") {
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
    return json({
      below_14: { used: used.below_14, limit: settings.true_love_vote_limit_below_14, remaining: Math.max(Number(settings.true_love_vote_limit_below_14) - used.below_14, 0) },
      at_least_14: { used: used.at_least_14, limit: settings.true_love_vote_limit_at_least_14, remaining: Math.max(Number(settings.true_love_vote_limit_at_least_14) - used.at_least_14, 0) },
    });
  }
  if (path === "/api/v1/guess-game/vote" && (method === "POST" || method === "DELETE")) {
    const user = requireUser(db, request);
    if (!can(getPhaseStatus(db), "quality_vote")) throw new ApiError(409, "当前阶段不能投票");
    const body = await readJson(request);
    const chartId = requireInt(body, "chart_id");
    const voteType = requireString(body, "vote_type");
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
    recordDomainEvent(db, "guess.state", { chart_id: chartId });
    const myVotes = (db.query("SELECT vote_type FROM guess_votes WHERE chart_id = ? AND user_id = ?").all(chartId, user.id) as Array<{ vote_type: string }>).map((row) => row.vote_type);
    return json({ message: method === "POST" ? "已投票" : "已取消投票", my_votes: myVotes.sort(), vote_counts: { love: 0, funny: 0 } });
  }
  if (parts[0] === "guess-game" && parts[1] === "charts" && parts[2] && parts[3] === "comments" && method === "GET") {
    const rows = db.query("SELECT * FROM guess_comments WHERE chart_id = ? ORDER BY created_at").all(Number(parts[2])) as Array<Record<string, unknown>>;
    return json(rows.map((row) => ({ id: row.id, content: row.content, user: publicUserPayload(loadUserWithRoles(db, Number(row.user_id))!), created_at: formatNaiveJson(String(row.created_at)) })));
  }
  if (parts[0] === "guess-game" && parts[1] === "charts" && parts[2] && parts[3] === "comments" && method === "POST") {
    const user = requireUser(db, request);
    const body = await readJson(request);
    const content = requireString(body, "content", 1, 500);
    db.query("INSERT INTO guess_comments (chart_id, user_id, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(Number(parts[2]), user.id, content, utcNowSqlite(), utcNowSqlite());
    const row = db.query("SELECT * FROM guess_comments WHERE user_id = ? ORDER BY id DESC LIMIT 1").get(user.id) as Record<string, unknown>;
    recordDomainEvent(db, "guess.state", { chart_id: Number(parts[2]) });
    return json({ id: row.id, content: row.content, user: publicUserPayload(user), created_at: formatNaiveJson(String(row.created_at)) });
  }
  if (path === "/api/v1/guess-game/designer-guesses" && method === "GET") {
    const user = optionalUser(db, request);
    const canView = Boolean(user && can(getPhaseStatus(db), "normal_submission_public"));
    if (!canView) return json({ can_guess: false, candidates: [], states: [] });
    const eventId = currentEventId(db);
    const charts = db.query("SELECT * FROM guess_charts WHERE event_id = ? AND source_submission_type IN ('normal','j') ORDER BY id").all(eventId) as Array<Record<string, unknown>>;
    const candidates = db.query("SELECT user_id, display_id FROM guess_author_candidates WHERE event_id = ?").all(eventId);
    return json({ can_guess: can(getPhaseStatus(db), "author_guess"), candidates, states: charts.map((chart) => ({ chart_id: chart.id, guessed_user_id: null })) });
  }
  if (parts[0] === "guess-game" && parts[1] === "charts" && parts[2] && (parts[3] === "designer-guess" || parts[3] === "author-guess")) {
    const user = optionalUser(db, request);
    const chartId = Number(parts[2]);
    if (method === "GET") {
      return json({ can_guess: Boolean(user && can(getPhaseStatus(db), "author_guess")), candidates: [], my_guess_user_id: null });
    }
    const current = requireUser(db, request);
    if (!can(getPhaseStatus(db), "author_guess")) throw new ApiError(409, "当前阶段不能猜测作者");
    if (method === "PUT") {
      const body = await readJson(request);
      db.query("INSERT OR REPLACE INTO guess_author_guesses (chart_id, user_id, guessed_user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(
        chartId,
        current.id,
        requireInt(body, "guessed_user_id"),
        utcNowSqlite(),
        utcNowSqlite(),
      );
      recordDomainEvent(db, "guess.state", { chart_id: chartId });
      return json({ message: "已保存谱师猜测" });
    }
    if (method === "DELETE") {
      db.query("DELETE FROM guess_author_guesses WHERE chart_id = ? AND user_id = ?").run(chartId, current.id);
      return json({ message: "已清除谱师猜测" });
    }
  }
  if (path === "/api/v1/admin/guess-game/charts" && method === "GET") {
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    const rows = db.query("SELECT * FROM guess_charts WHERE event_id = ? ORDER BY created_at DESC").all(currentEventId(db)) as Array<Record<string, unknown>>;
    return json(rows.map((row) => serializeChart(db, row, null, true)));
  }

  // Archive
  if (path === "/api/v1/guess-archive/editions" && method === "GET") {
    const rows = db
      .query("SELECT events.id, events.name, events.slug, COUNT(guess_charts.id) AS chart_count FROM events LEFT JOIN guess_charts ON guess_charts.event_id = events.id WHERE events.is_current = 0 GROUP BY events.id ORDER BY events.id DESC")
      .all();
    return json(rows);
  }
  if (path === "/api/v1/guess-archive/charts" && method === "GET") {
    const eventId = query(request).get("event_id");
    const rows = (
      eventId
        ? db.query("SELECT guess_charts.* FROM guess_charts JOIN events ON events.id = guess_charts.event_id WHERE events.is_current = 0 AND guess_charts.event_id = ? ORDER BY guess_charts.id").all(Number(eventId))
        : db.query("SELECT guess_charts.* FROM guess_charts JOIN events ON events.id = guess_charts.event_id WHERE events.is_current = 0 ORDER BY events.id DESC, guess_charts.id").all()
    ) as Array<Record<string, unknown>>;
    return json(rows.map((row) => serializeChart(db, row, null)));
  }
  if (parts[0] === "guess-archive" && parts[1] === "charts" && parts[2] && !parts[3] && method === "GET") {
    const chart = db.query("SELECT guess_charts.* FROM guess_charts JOIN events ON events.id = guess_charts.event_id WHERE guess_charts.id = ? AND events.is_current = 0").get(Number(parts[2])) as Record<string, unknown> | null;
    if (!chart) throw new ApiError(404, "谱面不存在");
    return json(serializeChart(db, chart, null));
  }
  if (parts[0] === "guess-archive" && parts[1] === "charts" && parts[2] && parts[3] === "cover" && method === "GET") {
    const chart = db.query("SELECT * FROM guess_charts WHERE id = ?").get(Number(parts[2])) as Record<string, unknown> | null;
    if (!chart?.cover_path) throw new ApiError(404, "谱面封面不存在");
    return fileResponse(resolve(getSettings().assetsDir, "guess-covers", basename(String(chart.cover_path))), { "cache-control": "public, max-age=31536000, immutable" });
  }

  // Submissions
  if (path === "/api/v1/submissions/targets" && method === "GET") {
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
    return json({
      is_open: can(getPhaseStatus(db), "submission"),
      targets: songs.map((song) => ({
        song: serializeSong(db, song),
        source_kind: Number(song.submitted_by_id) === user.id ? "self" : "assigned",
        submission: bySong.has(Number(song.id)) ? serializeSubmission(db, bySong.get(Number(song.id))!) : null,
      })),
    });
  }
  if (path === "/api/v1/submissions" && method === "GET") {
    const user = requireUser(db, request);
    requireParticipant(user);
    const rows = db.query("SELECT * FROM submissions WHERE event_id = ? AND user_id = ? ORDER BY created_at DESC").all(currentEventId(db), user.id) as Array<Record<string, unknown>>;
    return json(rows.map((row) => serializeSubmission(db, row)));
  }
  if (path === "/api/v1/submissions/upload-intents" && method === "POST") {
    const user = requireUser(db, request);
    requireParticipant(user);
    if (!can(getPhaseStatus(db), "submission")) throw new ApiError(409, "投稿尚未开放");
    const body = await readJson(request);
    const track = normalizeTrack(body.track);
    const eventId = currentEventId(db);
    let songId = body.song_id == null ? null : Number(body.song_id);
    const submissionId = body.submission_id == null ? null : Number(body.submission_id);
    if (track !== "exhibition" && songId == null && submissionId == null) throw new ApiError(422, "普通和 J 投稿必须关联候选曲目");
    if (songId != null) eligibleSong(db, eventId, user.id, songId);
    const fileName = requireString(body, "file_name", 1, 255);
    const fileSize = requireInt(body, "file_size");
    const contentType = typeof body.content_type === "string" ? body.content_type : "application/octet-stream";
    const id = crypto.randomUUID().replaceAll("-", "");
    const objectKey = `events/${eventId}/uploads/${id}/${fileName}`;
    const expires = new Date(Date.now() + getSettings().uploadIntentTtlSeconds * 1000).toISOString().replace("T", " ").replace("Z", "");
    const now = utcNowSqlite();
    db.query(
      `INSERT INTO submission_upload_intents (id, event_id, user_id, source_song_id, replace_submission_id, track, file_name, file_size, content_type, object_key, acknowledge_ban_warning, is_admin, status, error_message, expires_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'pending', '', ?, ?, ?)`,
    ).run(id, eventId, user.id, songId, submissionId, track, fileName, fileSize, contentType, objectKey, body.acknowledge_ban_warning ? 1 : 0, expires, now, now);
    return json({
      id,
      upload_url: await getObjectStore().createUploadUrl(id, contentType, objectKey),
      method: "PUT",
      headers: { "Content-Type": contentType },
      expires_at: expires,
    });
  }
  if (parts[0] === "submissions" && parts[1] === "upload-intents" && parts[2] && parts[3] === "content" && method === "PUT") {
    const user = requireUser(db, request);
    if (getObjectStore().backend !== "local") throw new ApiError(404, "本地上传入口未启用");
    const intent = db.query("SELECT * FROM submission_upload_intents WHERE id = ?").get(parts[2]) as Record<string, unknown> | null;
    if (!intent || Number(intent.user_id) !== user.id) throw new ApiError(404, "上传意图不存在");
    const bytes = Buffer.from(await request.arrayBuffer());
    if (bytes.length !== Number(intent.file_size)) throw new ApiError(422, "上传文件大小与声明值不一致");
    await getObjectStore().putBytes(String(intent.object_key), bytes, String(intent.content_type));
    return empty(204);
  }
  if (parts[0] === "submissions" && parts[1] === "upload-intents" && parts[2] && parts[3] === "complete" && method === "POST") {
    const user = requireUser(db, request);
    const intent = db.query("SELECT * FROM submission_upload_intents WHERE id = ?").get(parts[2]) as Record<string, unknown> | null;
    if (!intent || Number(intent.user_id) !== user.id) throw new ApiError(404, "上传意图不存在");
    try {
      const info = await getObjectStore().head(String(intent.object_key));
      if (info.size !== Number(intent.file_size)) throw new ApiError(409, "R2 中尚未找到完整上传文件，请重试");
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(409, "R2 中尚未找到完整上传文件，请重试");
    }
    return json(serializeProcessingJob(db, enqueueUploadJob(db, intent)));
  }
  if (parts[0] === "submissions" && parts[1] === "upload-intents" && parts[2] && parts[3] === "status" && method === "GET") {
    const user = requireUser(db, request);
    const job = db.query("SELECT * FROM submission_processing_jobs WHERE upload_intent_id = ?").get(parts[2]) as Record<string, unknown> | null;
    if (!job || Number(job.user_id) !== user.id) throw new ApiError(404, "处理任务不存在");
    return json(serializeProcessingJob(db, job));
  }
  if (path === "/api/v1/submissions/processing-jobs" && method === "GET") {
    const user = requireUser(db, request);
    const jobs = db.query("SELECT * FROM submission_processing_jobs WHERE user_id = ? ORDER BY created_at DESC").all(user.id) as Array<Record<string, unknown>>;
    return json(jobs.map((job) => serializeProcessingJob(db, job)));
  }
  if (parts[0] === "submissions" && parts[1] === "processing-jobs" && parts[2] && parts[3] === "cancel" && method === "POST") {
    const user = requireUser(db, request);
    const job = db.query("SELECT * FROM submission_processing_jobs WHERE id = ? AND user_id = ?").get(parts[2], user.id) as Record<string, unknown> | null;
    if (!job) throw new ApiError(404, "处理任务不存在");
    if (job.status !== "queued") throw new ApiError(409, "任务已经开始处理，无法取消");
    db.query("UPDATE submission_processing_jobs SET status='cancelled', updated_at=? WHERE id=?").run(utcNowSqlite(), job.id);
    return json(serializeProcessingJob(db, db.query("SELECT * FROM submission_processing_jobs WHERE id = ?").get(job.id as string) as Record<string, unknown>));
  }
  if (parts[0] === "submissions" && parts[1] === "upload-intents" && parts[2] && method === "DELETE") {
    const user = requireUser(db, request);
    const intent = db.query("SELECT * FROM submission_upload_intents WHERE id = ? AND user_id = ?").get(parts[2], user.id) as Record<string, unknown> | null;
    if (!intent) throw new ApiError(404, "上传意图不存在");
    db.query("UPDATE submission_upload_intents SET status='cancelled', updated_at=? WHERE id=?").run(utcNowSqlite(), intent.id);
    return empty(204);
  }
  if (parts[0] === "submissions" && parts[1] && parts[2] === "download" && method === "GET") {
    const user = requireUser(db, request);
    const row = db.query("SELECT * FROM submissions WHERE id = ? AND user_id = ?").get(Number(parts[1]), user.id) as Record<string, unknown> | null;
    if (!row) throw new ApiError(404, "投稿不存在");
    if (isExtractedStorage(String(row.storage_path))) {
      const manifest = await loadManifest(String(row.storage_path));
      const materialized = await materializedMembers(manifest);
      const entries = Object.entries(materialized.files).map(([name, path]) => ({ name, data: readFileSync(path), stored: true }));
      materialized.cleanup();
      return zipResponse(buildZip(entries), zipDownloadName(String(row.file_name)));
    }
    return fileDownloadResponse(getObjectStore().pathFor(String(row.storage_path)), String(row.file_name));
  }
  if (parts[0] === "submissions" && parts[1] && method === "DELETE") {
    const user = requireUser(db, request);
    requireParticipant(user);
    if (!can(getPhaseStatus(db), "submission")) throw new ApiError(409, "投稿尚未开放");
    const row = db.query("SELECT * FROM submissions WHERE id = ? AND user_id = ?").get(Number(parts[1]), user.id);
    if (!row) throw new ApiError(404, "投稿不存在");
    db.query("DELETE FROM submissions WHERE id = ?").run(Number(parts[1]));
    return json({ message: "投稿已删除" });
  }
  // Swap
  if (path === "/api/v1/swap/me" && method === "GET") return json(mySwapPayload(db, requireUser(db, request)));
  if (path === "/api/v1/swap/me/roll" && method === "POST") {
    const user = requireUser(db, request);
    const body = await readJson(request);
    const ids = Array.isArray(body.assignment_ids) ? body.assignment_ids.map(Number) : [];
    return json(rollForUser(db, user, ids, typeof body.mode === "string" ? body.mode : "return_and_draw"));
  }
  if (path === "/api/v1/swap/me" && (method === "PUT" || method === "DELETE")) gone();
  if (path === "/api/v1/admin/swap/audit" && method === "GET") {
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    return json(swapAudit(db));
  }
  if (path.startsWith("/api/v1/admin/swap/") && method === "POST") {
    requireRoles(requireUser(db, request), ["admin"]);
    gone();
  }

  // Preview
  if (parts[0] === "submissions" && parts[1] && parts[2] === "preview-manifest" && method === "GET") {
    const user = requireUser(db, request);
    const submission = db.query("SELECT * FROM submissions WHERE id = ? AND event_id = ?").get(Number(parts[1]), currentEventId(db)) as Record<string, unknown> | null;
    if (!submission || (Number(submission.user_id) !== user.id && !hasAdminAccess(user) && !hasRole(user, "pool_editor"))) throw new ApiError(404, "投稿不存在");
    const bundle = await ensurePreviewBundle(db, { eventId: currentEventId(db), sourceType: "submission", sourceId: Number(submission.id), sourceStoragePath: String(submission.storage_path) });
    return json(manifestPayload(db, bundle, `${url.protocol}//${url.host}`), 200, { "cache-control": "private, no-store" });
  }
  if (parts[0] === "guess-game" && parts[1] === "charts" && parts[2] && parts[3] === "preview-manifest" && method === "GET") {
    const chart = db.query("SELECT * FROM guess_charts WHERE id = ?").get(Number(parts[2])) as Record<string, unknown> | null;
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
  if (parts[0] === "preview-assets" && parts[1] && method === "GET") {
    if (getObjectStore().backend !== "local") throw new ApiError(404, "资源不存在");
    try {
      const parsed = parseLocalAssetToken(parts[1]);
      const pathOnDisk = getObjectStore().pathFor(parsed.key);
      if (!existsSync(pathOnDisk)) throw new ApiError(404, "资源不存在");
      return fileResponse(pathOnDisk, { "cache-control": "private, max-age=60", "accept-ranges": "bytes" }, parsed.mime);
    } catch (error) {
      if (error instanceof Error && error.name === "TimeoutError") throw new ApiError(410, "预览地址已过期");
      throw new ApiError(404, "资源不存在");
    }
  }

  // Webhooks
  if (path === "/api/v1/admin/webhook-integrations" && method === "GET") {
    requireRoles(requireUser(db, request), ["owner"]);
    return json((db.query("SELECT * FROM webhook_integrations ORDER BY created_at DESC").all() as Array<Record<string, unknown>>).map((row) => integrationPayload(db, row)));
  }
  if (path === "/api/v1/admin/webhook-integrations" && method === "POST") {
    const owner = requireUser(db, request);
    requireRoles(owner, ["owner"]);
    const body = await readJson(request);
    const created = createIntegration(db, requireString(body, "name", 1, 120), owner.id);
    return json({ integration_id: created.integration.id, integration_token: created.token, webhook_secret: created.secret }, 201);
  }
  if (parts[0] === "admin" && parts[1] === "webhook-integrations" && parts[2] && parts[3] === "rotate-credentials" && method === "POST") {
    requireRoles(requireUser(db, request), ["owner"]);
    const integration = db.query("SELECT * FROM webhook_integrations WHERE id = ? AND is_active = 1").get(parts[2]) as Record<string, unknown> | null;
    if (!integration) throw new ApiError(404, "Webhook integration not found");
    const rotated = rotateIntegration(db, integration);
    return json({ integration_id: integration.id, integration_token: rotated.token, webhook_secret: rotated.secret });
  }
  if (parts[0] === "admin" && parts[1] === "webhook-integrations" && parts[2] && parts[3] === "test" && method === "POST") {
    requireRoles(requireUser(db, request), ["owner"]);
    const integration = db.query("SELECT * FROM webhook_integrations WHERE id = ? AND is_active = 1").get(parts[2]) as Record<string, unknown> | null;
    if (!integration) throw new ApiError(404, "Webhook integration not found");
    return json({ event_id: createTestDelivery(db, integration).id, status: "queued" }, 202);
  }
  if (parts[0] === "admin" && parts[1] === "webhook-integrations" && parts[2] && parts[3] === "retry-failed" && method === "POST") {
    requireRoles(requireUser(db, request), ["owner"]);
    const integration = db.query("SELECT * FROM webhook_integrations WHERE id = ? AND is_active = 1").get(parts[2]) as Record<string, unknown> | null;
    if (!integration) throw new ApiError(404, "Webhook integration not found");
    const retried = retryFailedDeliveries(db, integration);
    return json({ message: `Queued ${retried} failed deliveries`, retried });
  }
  if (parts[0] === "admin" && parts[1] === "webhook-integrations" && parts[2] && method === "DELETE") {
    requireRoles(requireUser(db, request), ["owner"]);
    db.query("UPDATE webhook_integrations SET is_active=0, revoked_at=?, updated_at=? WHERE id=?").run(utcNowSqlite(), utcNowSqlite(), parts[2]);
    return empty(204);
  }
  if (path === "/api/v1/integrations/webhook-subscription" && method === "PUT") {
    const integration = integrationFromRequest(request, db);
    const body = await readJson(request);
    const endpoint = upsertEndpoint(db, integration, requireString(body, "callback_url"), Array.isArray(body.events) ? body.events.map(String) : [], Number(body.schema_version ?? 1));
    db.query("UPDATE webhook_endpoints SET status='active', verified_at=?, activated_at=?, updated_at=? WHERE id=?").run(utcNowSqlite(), utcNowSqlite(), utcNowSqlite(), endpoint.id);
    return json(endpointPayload(db.query("SELECT * FROM webhook_endpoints WHERE id = ?").get(endpoint.id as string) as Record<string, unknown>));
  }
  if (path === "/api/v1/integrations/webhook-subscription" && method === "GET") {
    const integration = integrationFromRequest(request, db);
    const endpoint = db.query("SELECT * FROM webhook_endpoints WHERE integration_id = ?").get(integration.id as string) as Record<string, unknown> | null;
    if (!endpoint || endpoint.status === "revoked") throw new ApiError(404, "Webhook subscription not found");
    return json(endpointPayload(endpoint));
  }
  if (path === "/api/v1/integrations/webhook-subscription" && method === "DELETE") {
    cancelSubscription(db, integrationFromRequest(request, db));
    return empty(204);
  }
  if (path === "/api/v1/integrations/webhook-subscription/test" && method === "POST") {
    const integration = integrationFromRequest(request, db);
    return json({ event_id: createTestDelivery(db, integration).id, status: "queued" }, 202);
  }
  if (parts[0] === "integrations" && parts[1] === "webhook-assets" && parts[2] && method === "GET") {
    validateAssetSignature(parts[2], query(request).get("endpoint") ?? "", Number(query(request).get("expires")), query(request).get("signature") ?? "");
    const asset = db.query("SELECT * FROM webhook_event_assets WHERE id = ?").get(parts[2]) as Record<string, unknown> | null;
    if (!asset) throw new ApiError(404, "Webhook cover asset not found");
    const bytes = await getObjectStore().getBytes(String(asset.object_key));
    return new Response(bytes, { headers: { "content-type": String(asset.content_type), "cache-control": "private, max-age=3600", "content-encoding": "identity" } });
  }

  // Admin users / events / reset / metrics / song pool
  if (parts[0] === "admin" && parts[1] === "users" && parts[2] && method === "PUT") {
    const actor = requireUser(db, request);
    requireRoles(actor, ["admin"]);
    const user = loadUserWithRoles(db, Number(parts[2]));
    if (!user) throw new ApiError(404, "用户不存在");
    const body = await readJson(request);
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
    return json(userPayload(loadUserWithRoles(db, user.id)!));
  }
  if (path === "/api/v1/admin/users/reset-password" && method === "POST") {
    const actor = requireUser(db, request);
    requireRoles(actor, ["admin"]);
    const body = await readJson(request);
    const user = loadUserWithRoles(db, requireInt(body, "user_id"));
    if (!user) throw new ApiError(404, "用户不存在");
    if (isOwner(user)) throw new ApiError(403, "owner 账号密码不能通过管理接口重置");
    if ((hasRole(user, "admin") || isOwner(user)) && !isOwner(actor)) throw new ApiError(403, "only the owner can reset administrator passwords");
    db.query("UPDATE users SET password_hash=?, updated_at=? WHERE id=?").run(await hashPassword(requireString(body, "new_password", 6, 128)), utcNowSqlite(), user.id);
    db.query("DELETE FROM user_sessions WHERE user_id = ?").run(user.id);
    return json({ message: "密码已重置，该账号的登录会话已全部注销" });
  }
  if (path === "/api/v1/admin/events/rotate" && method === "POST") {
    requireRoles(requireUser(db, request), ["admin"]);
    const body = await readJson(request);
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
    recordDomainEvent(db, "contest.updated", { event_id: current.id });
    return json({
      message: `已归档并开启「${name}」`,
      archived_event: eventRead(db, archivedId),
      current_event: eventRead(db, current.id),
      purged_public_packages: 0,
    });
  }
  if (path === "/api/v1/admin/event/phases" && method === "PUT") {
    requireRoles(requireUser(db, request), ["admin"]);
    const body = await readJson(request);
    const eventId = currentEventId(db);
    const phases = Array.isArray(body.phases) ? (body.phases as Array<Record<string, unknown>>) : [];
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
    recordDomainEvent(db, "contest.updated", { event_id: eventId });
    return json(phaseSchedule(db));
  }
  if (path === "/api/v1/admin/reset" && method === "POST") {
    requireRoles(requireUser(db, request), ["admin"]);
    const body = await readJson(request);
    if (body.confirmation !== "清除全部数据") throw new ApiError(400, "请输入准确的确认词：清除全部数据");
    for (const table of ["guess_votes", "guess_comments", "guess_author_guesses", "guess_charts", "submissions", "draw_assignments", "songs", "swap_request_items", "swap_requests", "swap_rounds"]) {
      db.query(`DELETE FROM ${table}`).run();
    }
    return new Response(JSON.stringify({ message: "已清除全部数据" }), { headers: { "content-type": "application/json", "set-cookie": cookieHeader(null) } });
  }
  if (path === "/api/v1/admin/song-pool" && method === "GET") {
    requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
    const songs = db.query("SELECT * FROM songs WHERE event_id = ? ORDER BY created_at DESC").all(currentEventId(db)) as Array<Record<string, unknown>>;
    return json(songs.map((song) => serializeSong(db, song, true)));
  }

  const extra = await handleMoreRoutes(request);
  if (extra) return extra;
  return null;
}

void zipDownloadSafe;
void needsGeneratedOriginalZip;
void statSync;
void extname;
void readJson;
