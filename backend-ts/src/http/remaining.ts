import { basename } from "node:path";
import { formatNaiveJson } from "../core/time.ts";
import { getSettings } from "../core/config.ts";
import { ApiError } from "../core/errors.ts";
import { getDb } from "../db/client.ts";
import { getObjectStore } from "../modules/storage/objectStorage.ts";
import { buildStreamingZip, safeDownloadName, zipResponse } from "../modules/storage/downloads.ts";
import { buildChartZip, isExtractedStorage, needsGeneratedOriginalZip, zipDownloadName } from "../modules/storage/chartStorage.ts";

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
    payload.love_vote_bucket_override = chart.love_vote_bucket_override;
    delete payload.cover_thumb_path;
  }
  return payload;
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

function extractedGuessSource(db: ReturnType<typeof getDb>, chart: Record<string, unknown>): { storagePath: string; fileName: string } | null {
  const sourceId = chart.source_submission_id == null ? null : Number(chart.source_submission_id);
  const sourceType = String(chart.source_submission_type ?? "");
  if (sourceId != null && ["normal", "j", "exhibition"].includes(sourceType)) {
    const submission = db.query("SELECT event_id, storage_path, file_name FROM submissions WHERE id = ?").get(sourceId) as
      | { event_id: number; storage_path: string | null; file_name: string }
      | null;
    if (submission && Number(submission.event_id) === Number(chart.event_id) && isExtractedStorage(submission.storage_path)) {
      return { storagePath: String(submission.storage_path), fileName: String(submission.file_name || "chart.zip") };
    }
  }
  if (sourceId != null && sourceType === "admin") {
    const archive = db.query("SELECT event_id, storage_path, file_name FROM admin_guess_archives WHERE id = ?").get(sourceId) as
      | { event_id: number; storage_path: string | null; file_name: string }
      | null;
    if (archive && Number(archive.event_id) === Number(chart.event_id) && isExtractedStorage(archive.storage_path)) {
      return { storagePath: String(archive.storage_path), fileName: String(archive.file_name || "chart.zip") };
    }
  }
  return null;
}

function extractedArchiveSource(db: ReturnType<typeof getDb>, chart: Record<string, unknown>): { storagePath: string; fileName: string } | null {
  return extractedGuessSource(db, chart);
}

export async function guessChartDownload(db: ReturnType<typeof getDb>, chart: Record<string, unknown>): Promise<Response> {
  const source = extractedGuessSource(db, chart);
  if (!source) throw new ApiError(404, "该谱面没有可下载的投稿文件");
  const bytes = await buildChartZip(source.storagePath, "public");
  return zipResponse(bytes, chartDownloadName(chart, "chart-package.zip"), null, "file");
}

export async function guessChartMetadata(db: ReturnType<typeof getDb>, chart: Record<string, unknown>) {
  const source = extractedGuessSource(db, chart);
  if (!source) throw new ApiError(404, "该谱面没有可下载的投稿文件");
  const bytes = await buildChartZip(source.storagePath, "public");
  return {
    download_url: `/api/v1/guess-game/charts/${chart.id}/download`,
    file_name: chartDownloadName(chart, "chart-package.zip"),
    file_size: bytes.length,
    files: [],
  };
}

export async function archiveChartDownload(db: ReturnType<typeof getDb>, chart: Record<string, unknown>): Promise<Response> {
  const source = extractedArchiveSource(db, chart);
  if (!source) throw new ApiError(404, "该谱面没有可下载的原始文件");
  const bytes = await buildChartZip(source.storagePath, "original");
  return zipResponse(bytes, chartDownloadName(chart, zipDownloadName(source.fileName)), null, "file");
}

export async function archiveChartMetadata(db: ReturnType<typeof getDb>, chart: Record<string, unknown>) {
  const source = extractedArchiveSource(db, chart);
  if (!source) throw new ApiError(404, "该谱面没有可下载的原始文件");
  const bytes = await buildChartZip(source.storagePath, "original");
  return {
    download_url: `/api/v1/guess-archive/charts/${chart.id}/download`,
    file_name: chartDownloadName(chart, zipDownloadName(source.fileName)),
    file_size: bytes.length,
    files: [],
  };
}

async function namedChartEntries(
  db: ReturnType<typeof getDb>,
  charts: Array<Record<string, unknown>>,
  missing: number[],
  style: "original" | "public",
  missingLabel: string,
) {
  const entries: Array<{ name: string; data: Buffer; stored: boolean; unixPermissions?: number }> = [];
  const used = new Set<string>();
  const skipped = missing.map((id) => (style === "public" ? `谱面 ID ${id} 不存在` : `谱面 ID ${id} 不存在或未归档`));
  for (const chart of charts) {
    const source = style === "public" ? extractedGuessSource(db, chart) : extractedArchiveSource(db, chart);
    if (!source) {
      skipped.push(style === "public" ? `ID ${chart.id}《${chart.title}》没有投稿来源` : `ID ${chart.id}《${chart.title}》没有可用原始包`);
      continue;
    }
    const fileName = style === "public" ? "chart-package.zip" : zipDownloadName(source.fileName);
    const base = chartDownloadName(chart, fileName, true);
    let name = base;
    let counter = 2;
    while (used.has(name.toLowerCase())) {
      const dot = base.lastIndexOf(".");
      name = `${dot >= 0 ? base.slice(0, dot) : base}_${counter}${dot >= 0 ? base.slice(dot) : ""}`;
      counter += 1;
    }
    used.add(name.toLowerCase());
    entries.push({ name, data: await buildChartZip(source.storagePath, style), stored: true, unixPermissions: 0o100644 });
  }
  if (!entries.length) throw new ApiError(404, missingLabel);
  if (skipped.length) entries.push({ name: "_下载报告.txt", data: Buffer.from(skipped.join("\n")), stored: true, unixPermissions: 0o600 });
  return entries;
}

export async function guessBatchDownload(
  db: ReturnType<typeof getDb>,
  charts: Array<Record<string, unknown>>,
  missing: number[],
  downloadToken?: string | null,
) {
  const entries = await namedChartEntries(db, charts, missing, "public", "所选谱面均无可下载文件");
  return zipResponse(await buildStreamingZip(entries), "guess-charts.zip", downloadToken);
}

export async function guessBatchMetadata(db: ReturnType<typeof getDb>, charts: Array<Record<string, unknown>>, missing: number[], ids: number[]) {
  const entries = await namedChartEntries(db, charts, missing, "public", "所选谱面均无可下载文件");
  const bytes = await buildStreamingZip(entries);
  return {
    download_url: `/api/v1/guess-game/charts/download.zip?ids=${ids.join(",")}`,
    file_name: "guess-charts.zip",
    file_size: bytes.length,
    files: [],
  };
}

export async function archiveBatchDownload(
  db: ReturnType<typeof getDb>,
  charts: Array<Record<string, unknown>>,
  missing: number[],
  downloadToken?: string | null,
) {
  const entries = await namedChartEntries(db, charts, missing, "original", "所选谱面均无可下载文件");
  return zipResponse(await buildStreamingZip(entries), "archive-charts.zip", downloadToken);
}

export async function archiveBatchMetadata(db: ReturnType<typeof getDb>, charts: Array<Record<string, unknown>>, missing: number[], ids: number[]) {
  const entries = await namedChartEntries(db, charts, missing, "original", "所选谱面均无可下载文件");
  const bytes = await buildStreamingZip(entries);
  return {
    download_url: `/api/v1/guess-archive/charts/download.zip?ids=${ids.join(",")}`,
    file_name: "archive-charts.zip",
    file_size: bytes.length,
    files: [],
  };
}

export async function submissionDownloadMetadata(row: Record<string, unknown>, downloadUrl: string) {
  const storagePath = String(row.storage_path || "");
  const fileName = String(row.file_name || "chart.zip");
  if (needsGeneratedOriginalZip(storagePath, fileName)) {
    try {
      const bytes = await buildChartZip(storagePath, "original");
      return { download_url: downloadUrl, file_name: zipDownloadName(fileName), file_size: bytes.length, files: [] };
    } catch {
      throw new ApiError(404, "投稿文件不存在");
    }
  }
  try {
    const info = await getObjectStore().head(storagePath);
    return { download_url: downloadUrl, file_name: fileName, file_size: info.size, files: [] };
  } catch {
    throw new ApiError(404, "投稿文件不存在");
  }
}

async function adminSubmissionEntries(db: ReturnType<typeof getDb>, rows: Array<Record<string, unknown>>) {
  const entries: Array<{ name: string; data: Buffer; stored: boolean; unixPermissions?: number }> = [];
  const missing: Array<Record<string, unknown>> = [];
  const used = new Set<string>();
  for (const row of rows) {
    const storage = String(row.storage_path || "");
    const generated = needsGeneratedOriginalZip(storage, String(row.file_name || ""));
    let data: Buffer;
    try {
      data = generated ? await buildChartZip(storage, "original") : await getObjectStore().getBytes(storage);
    } catch {
      missing.push(row);
      continue;
    }
    const user = db.query("SELECT user_code FROM users WHERE id = ?").get(row.user_id as number) as { user_code: string } | null;
    const song = row.source_song_id == null ? null : (db.query("SELECT song_name FROM songs WHERE id = ?").get(row.source_song_id as number) as { song_name: string } | null);
    const downloadName = generated ? zipDownloadName(String(row.file_name || "chart.zip")) : String(row.file_name || "chart.zip");
    const base = safeDownloadName(
      `${row.track}_${user?.user_code ?? row.user_id}_${song?.song_name ?? "未关联曲目"}_${row.id}_${downloadName}`,
      `submission_${row.id}.zip`,
    );
    let name = base;
    let counter = 2;
    while (used.has(name.toLowerCase())) {
      const dot = base.lastIndexOf(".");
      name = `${dot >= 0 ? base.slice(0, dot) : base}_${counter}${dot >= 0 ? base.slice(dot) : ""}`;
      counter += 1;
    }
    used.add(name.toLowerCase());
    entries.push({ name, data, stored: true, unixPermissions: 0o100644 });
  }
  if (!entries.length) throw new ApiError(404, "所选投稿文件均不存在");
  if (missing.length) {
    const report = `以下投稿文件不存在：\n${missing.map((row) => `- ID ${row.id}: ${row.file_name}`).join("\n")}`;
    entries.push({ name: "_下载报告.txt", data: Buffer.from(report), stored: true, unixPermissions: 0o600 });
  }
  return entries;
}

export async function adminBatchDownload(db: ReturnType<typeof getDb>, rows: Array<Record<string, unknown>>, downloadToken?: string | null) {
  return zipResponse(await buildStreamingZip(await adminSubmissionEntries(db, rows)), "submissions.zip", downloadToken);
}

export async function adminBatchMetadata(db: ReturnType<typeof getDb>, rows: Array<Record<string, unknown>>, downloadUrl: string) {
  const bytes = await buildStreamingZip(await adminSubmissionEntries(db, rows));
  return { download_url: downloadUrl, file_name: "submissions.zip", file_size: bytes.length, files: [] };
}
