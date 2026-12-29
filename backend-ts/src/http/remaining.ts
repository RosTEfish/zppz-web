import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import type { Database } from "bun:sqlite";
import { formatNaiveJson } from "../core/time.ts";
import { getSettings } from "../core/config.ts";
import { ApiError } from "../core/errors.ts";
import { getDb, getRow, type Row } from "../db/client.ts";
import { can, getPhaseStatus } from "../modules/events/phasePolicy.ts";
import { chartGroupIdentity } from "../modules/guessGame/service.ts";
import { getObjectStore } from "../modules/storage/objectStorage.ts";
import {
  fileDownloadResponse,
  MAX_BATCH_FILES,
  MAX_BATCH_SOURCE_BYTES,
  prepareStreamingZip,
  redirectDownload,
  safeDownloadName,
  type BatchZipEntry,
  type PreparedZip,
} from "../modules/storage/downloads.ts";
import { chartZipResponse, chartZipSize, extractedSourceSize, isExtractedStorage, needsGeneratedOriginalZip, writeChartZip, zipDownloadName } from "../modules/storage/chartStorage.ts";

type Style = "public" | "original";
const MISSING: Record<Style, string> = { public: "该谱面没有可下载的投稿文件", original: "该谱面没有可下载的原始文件" };
const AREA: Record<Style, string> = { public: "guess-game", original: "guess-archive" };
const BATCH_NAME: Record<Style, string> = { public: "guess-charts.zip", original: "archive-charts.zip" };

export function loveBucket(level: string, override?: unknown): "below_14" | "at_least_14" {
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
    payload.love_vote_bucket_override =
      chart.love_vote_bucket_override === "below_14" || chart.love_vote_bucket_override === "at_least_14" ? chart.love_vote_bucket_override : null;
    payload.love_vote_bucket_auto = loveBucket(String(chart.level));
    delete payload.cover_thumb_path;
  }
  return payload;
}

export function chartCanPreview(db: Database, chart: Record<string, unknown>): boolean {
  if (!getSettings().previewEnabled) return false;
  if (chart.source_submission_id == null) return false;
  const type = String(chart.source_submission_type ?? "");
  if (type === "admin" || ["normal", "j", "exhibition"].includes(type)) return true;
  return Boolean(
    db
      .query("SELECT 1 FROM preview_bundles WHERE source_type = 'submission' AND source_id = ? AND status = 'ready' LIMIT 1")
      .get(Number(chart.source_submission_id)),
  );
}

/** Public guess-page payload. Vote totals stay admin-only. */
export function serializePublicChart(db: Database, chart: Row, userId: number | null) {
  const status = getPhaseStatus(db);
  const type = String(chart.source_submission_type);
  const source = ["normal", "j", "exhibition"].includes(type)
    ? getRow(db, "SELECT storage_path, public_storage_path, public_package_status FROM submissions WHERE id = ?", chart.source_submission_id)
    : null;
  return {
    ...serializeChart(db, chart, userId),
    designer: chart.designer,
    love_votes: 0,
    funny_votes: 0,
    designer_guess_group: chartGroupIdentity(chart),
    can_download: type === "admin" || Boolean(source?.public_package_status === "ready" && (isExtractedStorage(String(source.storage_path)) || source.public_storage_path)),
    can_vote: type !== "exhibition" && can(status, "quality_vote"),
    can_comment: true,
    can_author_guess: ["normal", "j"].includes(type) && can(status, "author_guess"),
    can_preview: chartCanPreview(db, chart),
  };
}

function submitterLabel(user: { display_name?: unknown; user_code?: unknown } | null): string {
  if (!user) return "未知提交者";
  const label = String(user.display_name ?? "").trim() || String(user.user_code ?? "").trim();
  return label || "未知提交者";
}

export function serializeArchiveChart(db: ReturnType<typeof getDb>, chart: Record<string, unknown>) {
  const payload = serializeChart(db, chart, null);
  payload.designer = chart.designer;
  const event = db.query("SELECT name FROM events WHERE id = ?").get(chart.event_id as number) as { name: string } | null;
  const stem = chart.cover_path ? basename(String(chart.cover_path)).replace(/\.[^.]+$/, "") : "";
  const sourceType = String(chart.source_submission_type ?? "");
  const sourceId = chart.source_submission_id == null ? null : Number(chart.source_submission_id);
  let submitterUserId: number | null = null;
  let submitter = "未知提交者";
  let canDownload = false;
  if (sourceType === "admin") {
    submitter = "管理端导入";
    canDownload = sourceId != null && Boolean(db.query("SELECT id FROM admin_guess_archives WHERE id = ?").get(sourceId));
  } else if (sourceId != null && ["normal", "j", "exhibition"].includes(sourceType)) {
    const submission = db.query("SELECT user_id, storage_path FROM submissions WHERE id = ?").get(sourceId) as
      | { user_id: number; storage_path: string | null }
      | null;
    if (submission) {
      submitterUserId = Number(submission.user_id);
      const user = db.query("SELECT display_name, user_code FROM users WHERE id = ?").get(submission.user_id) as
        | { display_name: string; user_code: string }
        | null;
      submitter = submitterLabel(user);
      canDownload = Boolean(submission.storage_path);
    }
  }
  payload.event_id = chart.event_id;
  payload.event_name = event?.name ?? "";
  payload.submitter_user_id = submitterUserId;
  payload.submitter_label = submitter;
  payload.cover_path = chart.cover_path ? `/api/v1/guess-archive/charts/${chart.id}/cover?v=${stem}` : "";
  payload.cover_thumb_path = chart.cover_path ? `/api/v1/guess-archive/charts/${chart.id}/cover-thumb?v=${stem}` : "";
  payload.love_votes = 0;
  payload.funny_votes = 0;
  payload.my_votes = [];
  payload.can_download = canDownload;
  // Archived charts only require a linked source; public guess charts also need a ready/known source type.
  payload.can_preview = getSettings().previewEnabled && sourceId != null;
  return payload;
}

export function chartDownloadName(chart: Record<string, unknown>, fileName: string, includeId = false): string {
  const sourceLabel = chart.is_self_selected ? "自选" : "非自选";
  const prefix = includeId ? `${chart.id}_` : "";
  const suffix = fileName.includes(".") ? fileName.slice(fileName.lastIndexOf(".")) : "";
  return safeDownloadName(
    `${prefix}${chart.title}_${chart.level}_${sourceLabel}_${fileName}`,
    `chart_${chart.id}_${sourceLabel}${suffix}`,
  );
}

type ChartSource = { storagePath: string; fileName: string; sourceKey: string; generated: boolean; size: number };

function chartSourceRow(db: Database, chart: Row): { kind: "submission" | "admin"; row: Row } | null {
  if (chart.source_submission_id == null) return null;
  const type = String(chart.source_submission_type ?? "");
  const kind = type === "admin" ? "admin" : ["normal", "j", "exhibition"].includes(type) ? "submission" : null;
  if (!kind) return null;
  const table = kind === "admin" ? "admin_guess_archives" : "submissions";
  const row = getRow(db, `SELECT * FROM ${table} WHERE id = ? AND event_id = ?`, chart.source_submission_id, chart.event_id);
  return row ? { kind, row } : null;
}

function generatedSource(db: Database, chart: Row, style: Style): ChartSource | null {
  const source = chartSourceRow(db, chart);
  if (!source) return null;
  const storagePath = String(source.row.storage_path ?? "");
  const fileName = String(source.row.file_name || "chart.zip");
  if (style === "public" ? !isExtractedStorage(storagePath) : !needsGeneratedOriginalZip(storagePath, fileName)) return null;
  return { storagePath, fileName: style === "public" ? "chart-package.zip" : zipDownloadName(fileName), sourceKey: `${source.kind}:${source.row.id}`, generated: true, size: 0 };
}

async function objectSize(key: string): Promise<number | null> {
  try {
    return (await getObjectStore().head(key)).size;
  } catch {
    return null;
  }
}

async function legacySource(db: Database, chart: Row, style: Style): Promise<ChartSource | null> {
  const type = String(chart.source_submission_type ?? "");
  const source = chartSourceRow(db, chart);
  let storagePath = "";
  let fileName = "";
  let sourceKey = "";
  if (chart.source_submission_id != null && ["normal", "j", "exhibition"].includes(type)) {
    if (!source) return null;
    // Public guess downloads never fall back to the original upload.
    storagePath = String((style === "public" ? source.row.public_storage_path : source.row.storage_path) ?? "");
    fileName = style === "public" ? "chart-package.zip" : basename(String(source.row.file_name || "chart.zip"));
    sourceKey = `submission:${source.row.id}`;
  } else if (chart.source_submission_id != null && type === "admin" && (source || style === "original")) {
    if (!source) return null;
    storagePath = String(source.row.storage_path ?? "");
    fileName = String(source.row.file_name || "chart.zip");
    sourceKey = `admin:${source.row.id}`;
  } else if (chart.storage_path) {
    storagePath = String(chart.storage_path);
    fileName = basename(storagePath);
    sourceKey = `path:${storagePath}`;
  }
  if (!storagePath) return null;
  const size = await objectSize(storagePath);
  return size == null ? null : { storagePath, fileName, sourceKey, generated: false, size };
}

async function storedFileResponse(key: string, fileName: string): Promise<Response> {
  const store = getObjectStore();
  const url = await store.createDownloadUrl(key, fileName);
  if (url) return redirectDownload(url);
  const path = store.pathFor(key);
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) throw new ApiError(404, "投稿文件不存在");
  return fileDownloadResponse(path, fileName);
}

async function chartDownload(db: Database, chart: Row, style: Style): Promise<Response> {
  const source = generatedSource(db, chart, style) ?? (await legacySource(db, chart, style));
  if (!source) throw new ApiError(404, MISSING[style]);
  const name = chartDownloadName(chart, source.fileName);
  return source.generated ? chartZipResponse(source.storagePath, name, style) : storedFileResponse(source.storagePath, name);
}

async function chartMetadata(db: Database, chart: Row, style: Style) {
  const source = generatedSource(db, chart, style) ?? (await legacySource(db, chart, style));
  if (!source) throw new ApiError(404, MISSING[style]);
  const fileName = chartDownloadName(chart, source.fileName);
  const local = `${getSettings().apiPrefix}/${AREA[style]}/charts/${chart.id}/download`;
  if (source.generated) {
    const size = await chartZipSize(source.storagePath, style).catch(() => {
      throw new ApiError(404, MISSING[style]);
    });
    return { download_url: local, file_name: fileName, file_size: size, files: [] };
  }
  const url = await getObjectStore().createDownloadUrl(source.storagePath, fileName);
  return { download_url: url ?? local, file_name: fileName, file_size: source.size, files: [] };
}

export const guessChartDownload = (db: Database, chart: Row) => chartDownload(db, chart, "public");
export const guessChartMetadata = (db: Database, chart: Row) => chartMetadata(db, chart, "public");
export const archiveChartDownload = (db: Database, chart: Row) => chartDownload(db, chart, "original");
export const archiveChartMetadata = (db: Database, chart: Row) => chartMetadata(db, chart, "original");

function uniqueName(base: string, used: Set<string>): string {
  const suffix = extname(base);
  const stem = suffix ? base.slice(0, -suffix.length) : base;
  let name = base;
  for (let counter = 2; used.has(name.toLowerCase()); counter += 1) name = `${stem}_${counter}${suffix}`;
  used.add(name.toLowerCase());
  return name;
}

async function namedChartDownloads(db: Database, charts: Row[], missing: number[], style: Style) {
  const isPublic = style === "public";
  const skipped = missing.map((id) => (isPublic ? `谱面 ID ${id} 不存在` : `谱面 ID ${id} 不存在或未归档`));
  const seen = new Set<string>();
  const used = new Set<string>();
  const named: Array<ChartSource & { name: string }> = [];
  let total = 0;
  for (const chart of charts) {
    const label = `ID ${chart.id}《${chart.title}》`;
    const source = generatedSource(db, chart, style) ?? (await legacySource(db, chart, style));
    if (!source) {
      skipped.push(`${label}${isPublic ? "没有投稿来源" : "没有可用原始包"}`);
      continue;
    }
    if (seen.has(source.sourceKey)) {
      skipped.push(`${label}与已选谱面共用${isPublic ? "投稿文件" : "原始包"}，已去重`);
      continue;
    }
    if (source.generated) {
      const size = isExtractedStorage(source.storagePath) ? await extractedSourceSize(source.storagePath).catch(() => null) : await objectSize(source.storagePath);
      if (size == null) {
        skipped.push(`${label}${isPublic ? "投稿文件不存在" : "原始包文件不存在"}`);
        continue;
      }
      source.size = size;
    }
    seen.add(source.sourceKey);
    total += source.size;
    if (total > MAX_BATCH_SOURCE_BYTES) throw new ApiError(413, isPublic ? "所选投稿原文件总量不能超过 10 GiB" : "所选原始包总量不能超过 10 GiB");
    named.push({ ...source, name: uniqueName(chartDownloadName(chart, source.fileName, true), used) });
  }
  if (!named.length) throw new ApiError(404, "所选谱面均无可下载文件");
  return { named, skipped };
}

async function localObjectPath(key: string, target: string): Promise<string> {
  const store = getObjectStore();
  if (store.backend === "local") return store.pathFor(key);
  await store.downloadTo(key, target);
  return target;
}

async function buildBatch(fileName: string, fill: (dir: string) => Promise<{ entries: BatchZipEntry[]; report: string }>): Promise<PreparedZip> {
  const dir = mkdtempSync(join(tmpdir(), "zppz-batch-"));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  try {
    const { entries, report } = await fill(dir);
    return await prepareStreamingZip(entries, fileName, report, cleanup);
  } catch (error) {
    cleanup();
    throw error;
  }
}

async function prepareChartBatch(db: Database, charts: Row[], missing: number[], style: Style): Promise<PreparedZip> {
  const { named, skipped } = await namedChartDownloads(db, charts, missing, style);
  return buildBatch(BATCH_NAME[style], async (dir) => {
    const entries: BatchZipEntry[] = [];
    for (const [index, source] of named.entries()) {
      const target = join(dir, `${index}.zip`);
      if (source.generated) await writeChartZip(target, source.storagePath, style);
      entries.push({ name: source.name, path: source.generated ? target : await localObjectPath(source.storagePath, target) });
    }
    return { entries, report: skipped.join("\n") };
  });
}

function batchMetadata(prepared: PreparedZip, downloadUrl: string) {
  prepared.cleanup();
  return { download_url: downloadUrl, file_name: prepared.fileName, file_size: prepared.fileSize, files: [] };
}

async function chartBatchMetadata(db: Database, charts: Row[], missing: number[], ids: number[], style: Style) {
  const store = getObjectStore();
  if (store.backend === "r2" && !charts.some((chart) => generatedSource(db, chart, style))) {
    const { named } = await namedChartDownloads(db, charts, missing, style);
    const files = await Promise.all(named.map(async (source) => ({ download_url: (await store.createDownloadUrl(source.storagePath, source.name))!, file_name: source.name, file_size: source.size })));
    return { download_url: "", file_name: BATCH_NAME[style], file_size: files.reduce((total, file) => total + file.file_size, 0), files };
  }
  const prepared = await prepareChartBatch(db, charts, missing, style);
  return batchMetadata(prepared, `${getSettings().apiPrefix}/${AREA[style]}/charts/download.zip?${new URLSearchParams({ ids: ids.join(",") })}`);
}

export const guessBatchDownload = async (db: Database, charts: Row[], missing: number[]) => (await prepareChartBatch(db, charts, missing, "public")).response();
export const guessBatchMetadata = (db: Database, charts: Row[], missing: number[], ids: number[]) => chartBatchMetadata(db, charts, missing, ids, "public");
export const archiveBatchDownload = async (db: Database, charts: Row[], missing: number[]) => (await prepareChartBatch(db, charts, missing, "original")).response();
export const archiveBatchMetadata = (db: Database, charts: Row[], missing: number[], ids: number[]) => chartBatchMetadata(db, charts, missing, ids, "original");

export async function submissionDownload(row: Row): Promise<Response> {
  const storagePath = String(row.storage_path || "");
  const fileName = String(row.file_name || "chart.zip");
  if (needsGeneratedOriginalZip(storagePath, fileName)) return chartZipResponse(storagePath, zipDownloadName(fileName), "original");
  return storedFileResponse(storagePath, fileName);
}

export async function submissionDownloadMetadata(row: Row, downloadUrl: string) {
  const storagePath = String(row.storage_path || "");
  const fileName = String(row.file_name || "chart.zip");
  try {
    if (needsGeneratedOriginalZip(storagePath, fileName)) {
      return { download_url: downloadUrl, file_name: zipDownloadName(fileName), file_size: await chartZipSize(storagePath, "original"), files: [] };
    }
    const store = getObjectStore();
    const info = await store.head(storagePath);
    const url = await store.createDownloadUrl(storagePath, fileName);
    return { download_url: url ?? downloadUrl, file_name: fileName, file_size: info.size, files: [] };
  } catch {
    throw new ApiError(404, "投稿文件不存在");
  }
}

async function prepareAdminBatch(db: Database, rows: Row[]): Promise<PreparedZip> {
  if (rows.length > MAX_BATCH_FILES) throw new ApiError(413, `一次最多下载 ${MAX_BATCH_FILES} 份投稿`);
  return buildBatch("submissions.zip", async (dir) => {
    const entries: BatchZipEntry[] = [];
    const missing: Row[] = [];
    const used = new Set<string>();
    let total = 0;
    for (const row of rows) {
      const storage = String(row.storage_path || "");
      const fileName = String(row.file_name || "chart.zip");
      const generated = needsGeneratedOriginalZip(storage, fileName);
      let path = join(dir, `${row.id}.zip`);
      try {
        if (generated) await writeChartZip(path, storage, "original");
        else path = await localObjectPath(storage, path);
      } catch {
        missing.push(row);
        continue;
      }
      const stat = statSync(path, { throwIfNoEntry: false });
      if (!stat?.isFile()) {
        missing.push(row);
        continue;
      }
      total += stat.size;
      if (total > MAX_BATCH_SOURCE_BYTES) throw new ApiError(413, "所选投稿原文件总量不能超过 10 GiB");
      const user = getRow(db, "SELECT user_code FROM users WHERE id = ?", row.user_id);
      const song = row.source_song_id == null ? null : getRow(db, "SELECT song_name FROM songs WHERE id = ?", row.source_song_id);
      const downloadName = generated ? zipDownloadName(fileName) : fileName;
      const base = safeDownloadName(`${row.track}_${user?.user_code ?? row.user_id}_${song?.song_name ?? "未关联曲目"}_${row.id}_${downloadName}`, `submission_${row.id}${extname(downloadName)}`);
      entries.push({ name: uniqueName(base, used), path });
    }
    if (!entries.length) throw new ApiError(404, "所选投稿文件均不存在");
    return { entries, report: missing.length ? `以下投稿文件不存在：\n${missing.map((row) => `- ID ${row.id}: ${row.file_name}`).join("\n")}` : "" };
  });
}

export const adminBatchDownload = async (db: Database, rows: Row[]) => (await prepareAdminBatch(db, rows)).response();
export const adminBatchMetadata = async (db: Database, rows: Row[], downloadUrl: string) => batchMetadata(await prepareAdminBatch(db, rows), downloadUrl);
