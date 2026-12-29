import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, posix } from "node:path";
import type { Database } from "bun:sqlite";
import { getSettings } from "../../core/config.ts";
import { ApiError } from "../../core/errors.ts";
import { formatNaiveJson, formatSqliteUtc, parseSqliteUtc, utcNowSqlite } from "../../core/time.ts";
import { getRow, transaction, type Row } from "../../db/client.ts";
import { enqueueStorageDeletion, isExtractedStorage, previewKeysFromManifest } from "../storage/chartStorage.ts";
import { getObjectStore, materializedObject } from "../storage/objectStorage.ts";
import { ArchiveParseError, prepareArchive, VIDEO_MEMBER_NAMES } from "../guessGame/importer.ts";
import { signPreviewToken } from "./tokens.ts";

export type PreviewSource = { eventId: number; sourceType: string; sourceId: number; sourceStoragePath: string };

const ASSET_FIELDS = ["maidata_key", "track_key", "background_key", "video_key"] as const;
const MAIDATA_MIME = "text/plain; charset=utf-8";
const TRACK_MIME = "audio/mpeg";
const VIDEO_MIME = "video/mp4";
const BACKGROUND_MIMES: Record<string, string> = { "bg.png": "image/png", "bg.jpg": "image/jpeg" };

function loadBundle(db: Database, source: Omit<PreviewSource, "sourceStoragePath">): Row | null {
  return getRow(db, "SELECT * FROM preview_bundles WHERE event_id = ? AND source_type = ? AND source_id = ?", source.eventId, source.sourceType, source.sourceId);
}

function currentBundle(db: Database, source: PreviewSource): Row | null {
  const bundle = loadBundle(db, source);
  return bundle && bundle.source_storage_path === source.sourceStoragePath ? bundle : null;
}

export function previewCopyKeys(bundle: Row | null): string[] {
  if (!bundle) return [];
  return ASSET_FIELDS.map((field) => (bundle[field] == null ? "" : String(bundle[field]))).filter((key) => key.replaceAll("\\", "/").includes("/preview/"));
}

function copyPrefix(source: PreviewSource): string {
  const folder = source.sourceType === "submission" ? "submission" : "admin-archive";
  return `events/${source.eventId}/preview/${folder}/${source.sourceId}/${crypto.randomUUID().replaceAll("-", "")}`;
}

function requireSupported(trackName: string, backgroundName: string): string {
  if (trackName !== "track.mp3") throw new ArchiveParseError("track.ogg 当前格式暂不支持在线预览");
  const mime = BACKGROUND_MIMES[backgroundName];
  if (!mime) throw new ArchiveParseError("bg.webp 当前格式暂不支持在线预览");
  return mime;
}

async function dropObjects(keys: string[]): Promise<void> {
  for (const key of keys) {
    try {
      await getObjectStore().delete(key);
    } catch (error) {
      console.error("Failed to remove preview object", error);
    }
  }
}

export function createProcessingBundle(db: Database, options: PreviewSource & { force?: boolean }) {
  const existing = loadBundle(db, options);
  const shouldBuild = Boolean(options.force) || !existing || existing.source_storage_path !== options.sourceStoragePath;
  const now = utcNowSqlite();
  if (!existing) {
    db.query(
      `INSERT INTO preview_bundles (event_id, source_type, source_id, source_storage_path, status, video_status, video_error_message, error_code, error_message, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'processing', 'none', '', '', '', ?, ?)`,
    ).run(options.eventId, options.sourceType, options.sourceId, options.sourceStoragePath, now, now);
  } else if (shouldBuild) {
    db.query(
      "UPDATE preview_bundles SET status = 'processing', source_storage_path = ?, video_status = 'none', video_error_message = '', error_code = '', error_message = '', updated_at = ? WHERE id = ?",
    ).run(options.sourceStoragePath, now, existing.id);
  }
  return { bundle: loadBundle(db, options)!, shouldBuild };
}

function markFailed(db: Database, bundle: Row, status: string, errorCode: string, message: string): void {
  transaction(db, () => {
    for (const key of previewCopyKeys(bundle)) enqueueStorageDeletion(db, key);
    db.query(
      `UPDATE preview_bundles SET status = ?, error_code = ?, error_message = ?, maidata_key = NULL, track_key = NULL, background_key = NULL, video_key = NULL,
       maidata_mime = NULL, track_mime = NULL, background_mime = NULL, video_mime = NULL, video_status = 'none', video_error_message = '', updated_at = ? WHERE id = ?`,
    ).run(status, errorCode, message, utcNowSqlite(), bundle.id);
  });
}

function publishCore(
  db: Database,
  source: PreviewSource,
  assets: { maidata: string | null; track: string | null; background: string | null; backgroundMime: string; hasVideo: boolean },
): boolean {
  return transaction(db, () => {
    const bundle = currentBundle(db, source);
    if (!bundle) return false;
    for (const key of previewCopyKeys(bundle)) enqueueStorageDeletion(db, key);
    db.query(
      `UPDATE preview_bundles SET status = 'ready', maidata_key = ?, track_key = ?, background_key = ?, video_key = NULL,
       maidata_mime = ?, track_mime = ?, background_mime = ?, video_mime = NULL, video_status = ?, video_error_message = '',
       error_code = '', error_message = '', updated_at = ? WHERE id = ?`,
    ).run(assets.maidata, assets.track, assets.background, MAIDATA_MIME, TRACK_MIME, assets.backgroundMime, assets.hasVideo ? "processing" : "none", utcNowSqlite(), bundle.id);
    return true;
  });
}

async function buildCore(db: Database, source: PreviewSource, files?: Record<string, string>): Promise<void> {
  if (isExtractedStorage(source.sourceStoragePath)) {
    const keys = await previewKeysFromManifest(source.sourceStoragePath);
    const backgroundMime = requireSupported(keys.trackName, keys.backgroundName);
    publishCore(db, source, { maidata: keys.maidataKey, track: keys.trackKey, background: keys.backgroundKey, backgroundMime, hasVideo: Boolean(keys.videoName) });
    return;
  }
  if (!files) throw new ArchiveParseError("预览素材缺失");
  const trackName = ["track.mp3", "track.ogg"].find((name) => files[name]) ?? "";
  const backgroundName = ["bg.png", "bg.jpg", "bg.webp"].find((name) => files[name]) ?? "";
  const backgroundMime = requireSupported(trackName, backgroundName);
  const prefix = copyPrefix(source);
  const assets = { maidata: `${prefix}/maidata.txt`, track: `${prefix}/track.mp3`, background: `${prefix}/${backgroundName}` };
  const created: string[] = [];
  const store = getObjectStore();
  try {
    for (const [key, name, mime] of [
      [assets.maidata, "maidata.txt", MAIDATA_MIME],
      [assets.track, "track.mp3", TRACK_MIME],
      [assets.background, backgroundName, backgroundMime],
    ] as const) {
      await store.putFile(key, files[name]!, mime);
      created.push(key);
    }
    const hasVideo = VIDEO_MEMBER_NAMES.some((name) => files[name]);
    if (!publishCore(db, source, { ...assets, backgroundMime, hasVideo })) await dropObjects(created);
  } catch (error) {
    await dropObjects(created);
    throw error;
  }
}

/** Publish core preview assets. Failures are recorded on the bundle and never thrown. */
export async function publishPreviewCore(db: Database, source: PreviewSource, files?: Record<string, string>, failureMessage = "预览素材生成失败"): Promise<void> {
  try {
    await buildCore(db, source, files);
  } catch (error) {
    const bundle = currentBundle(db, source);
    if (!bundle) return;
    if (error instanceof ArchiveParseError && error.message.includes("暂不支持在线预览")) {
      markFailed(db, bundle, "unsupported", "unsupported_format", error.message.slice(0, 500));
      return;
    }
    console.error(`Preview build failed for ${source.sourceType}/${source.sourceId}`, error);
    markFailed(db, bundle, "failed", "preview_build_failed", error instanceof ArchiveParseError ? failureMessage : "预览素材生成失败，请稍后重试");
  }
}

export async function attachPreviewVideo(db: Database, source: PreviewSource, files?: Record<string, string>): Promise<void> {
  const bundle = currentBundle(db, source);
  if (!bundle || bundle.status !== "ready") return;
  try {
    let key: string | null = null;
    if (isExtractedStorage(source.sourceStoragePath)) {
      key = (await previewKeysFromManifest(source.sourceStoragePath)).videoKey;
    } else {
      const name = VIDEO_MEMBER_NAMES.find((item) => files?.[item]);
      if (name) {
        key = posix.join(posix.dirname(String(bundle.maidata_key ?? "")), "video.mp4");
        await getObjectStore().putFile(key, files![name]!, VIDEO_MIME);
      }
    }
    const latest = currentBundle(db, source);
    if (!latest || latest.status !== "ready") {
      if (key && key.includes("/preview/")) await dropObjects([key]);
      return;
    }
    db.query("UPDATE preview_bundles SET video_key = ?, video_mime = ?, video_status = ?, video_error_message = '', updated_at = ? WHERE id = ?").run(
      key,
      key ? VIDEO_MIME : null,
      key ? "ready" : "none",
      utcNowSqlite(),
      latest.id,
    );
  } catch (error) {
    console.error(`Preview video failed for ${source.sourceType}/${source.sourceId}`, error);
    const latest = currentBundle(db, source);
    if (latest) {
      db.query("UPDATE preview_bundles SET video_status = 'failed', video_error_message = '视频背景准备失败，预览将使用静态背景', updated_at = ? WHERE id = ?").run(
        utcNowSqlite(),
        latest.id,
      );
    }
  }
}

async function buildFullPreview(db: Database, source: PreviewSource): Promise<void> {
  const failure = "预览素材生成失败，请重新生成";
  if (!getSettings().previewEnabled) {
    const bundle = currentBundle(db, source);
    if (bundle) markFailed(db, bundle, "failed", "preview_build_failed", failure);
    return;
  }
  if (isExtractedStorage(source.sourceStoragePath)) {
    await publishPreviewCore(db, source, undefined, failure);
    await attachPreviewVideo(db, source);
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "zppz-preview-"));
  try {
    let files: Record<string, string>;
    try {
      const object = await materializedObject(source.sourceStoragePath, extname(source.sourceStoragePath).toLowerCase());
      try {
        files = (await prepareArchive(object.path, dir)).files;
      } finally {
        object.cleanup();
      }
    } catch (error) {
      console.error(`Preview build failed for ${source.sourceType}/${source.sourceId}`, error);
      const bundle = currentBundle(db, source);
      if (bundle) markFailed(db, bundle, "failed", "preview_build_failed", error instanceof ArchiveParseError ? failure : "预览素材生成失败，请稍后重试");
      return;
    }
    await publishPreviewCore(db, source, files, failure);
    await attachPreviewVideo(db, source, files);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function sourceStillCurrent(db: Database, source: PreviewSource): boolean {
  const table = source.sourceType === "submission" ? "submissions" : "admin_guess_archives";
  const row = getRow(db, `SELECT event_id, storage_path FROM ${table} WHERE id = ?`, source.sourceId);
  return Boolean(row && Number(row.event_id) === source.eventId && row.storage_path === source.sourceStoragePath);
}

export function preparePreviewManifest(db: Database, options: PreviewSource & { force?: boolean }) {
  const { bundle, shouldBuild } = createProcessingBundle(db, options);
  if (shouldBuild) {
    setTimeout(() => {
      void (async () => {
        if (sourceStillCurrent(db, options)) await buildFullPreview(db, options);
      })().catch((error) => console.error("Background preview build failed", error));
    }, 0);
  }
  return bundle;
}

export async function ensurePreviewBundle(db: Database, options: PreviewSource & { force?: boolean }) {
  const { shouldBuild } = createProcessingBundle(db, options);
  if (shouldBuild || loadBundle(db, options)?.status === "processing") await buildFullPreview(db, options);
  return loadBundle(db, options)!;
}

export function deletePreviewBundle(db: Database, eventId: number, sourceType: string, sourceId: number): void {
  const bundle = loadBundle(db, { eventId, sourceType, sourceId });
  if (!bundle) return;
  for (const key of previewCopyKeys(bundle)) enqueueStorageDeletion(db, key);
  db.query("DELETE FROM preview_bundles WHERE id = ?").run(bundle.id);
}

function previewExpiry(ttlSeconds: number): { text: string; date: Date } {
  const now = utcNowSqlite();
  const parsed = parseSqliteUtc(now)!;
  const expires = new Date(parsed.getTime() + ttlSeconds * 1000);
  // Keep the stored microseconds so the JSON timestamp keeps 6 fractional digits.
  const fraction = (now.includes(".") ? now.slice(now.indexOf(".") + 1) : "000000").padEnd(6, "0").slice(0, 6);
  const sqlite = `${formatSqliteUtc(expires).slice(0, 19)}.${fraction}`;
  return { text: formatNaiveJson(sqlite) ?? sqlite.replace(" ", "T"), date: expires };
}

export async function manifestPayload(db: Database, bundle: Row, baseUrl: string, selectedLevelSlot: number | null = null) {
  const settings = getSettings();
  const sourceTypes = bundle.source_type === "submission" ? "'normal','j','exhibition'" : "'admin'";
  const levels = (
    db
      .query(`SELECT source_level_slot, level FROM guess_charts WHERE event_id = ? AND source_submission_type IN (${sourceTypes}) AND source_submission_id = ? ORDER BY source_level_slot`)
      .all(bundle.event_id, bundle.source_id) as Array<{ source_level_slot: string; level: string }>
  )
    .map((row) => {
      const slot = Number(row.source_level_slot);
      return Number.isInteger(slot) && slot >= 1 && slot <= 7 ? { slot, difficulty_index: slot - 1, level: row.level } : null;
    })
    .filter((level): level is NonNullable<typeof level> => level != null);
  const payload: Record<string, unknown> = {
    status: bundle.status,
    message: bundle.error_message || (bundle.status === "processing" ? "预览素材准备中" : "预览已就绪"),
    source_version: createHash("sha256").update(String(bundle.source_storage_path)).digest("hex").slice(0, 16),
    expires_at: null,
    selected_level_slot: selectedLevelSlot,
    levels,
    assets: null,
    player_url: settings.previewPlayerUrl,
    renderer_url: settings.previewRendererUrl,
    player_origin: settings.previewPlayerOrigin,
  };
  if (bundle.status !== "ready") return payload;
  const expiresAt = previewExpiry(settings.previewUrlTtlSeconds);
  const store = getObjectStore();
  const assetUrl = async (key: unknown, mime: unknown) => {
    if (!key || !mime) return null;
    const direct = await store.createInlineUrl(String(key), String(mime), settings.previewUrlTtlSeconds);
    return direct ?? `${baseUrl}${settings.apiPrefix}/preview-assets/${signPreviewToken(String(key), String(mime), expiresAt.date)}`;
  };
  const [maidata, track, background, video] = await Promise.all([
    assetUrl(bundle.maidata_key, bundle.maidata_mime),
    assetUrl(bundle.track_key, bundle.track_mime),
    assetUrl(bundle.background_key, bundle.background_mime),
    bundle.video_status === "ready" ? assetUrl(bundle.video_key, bundle.video_mime) : null,
  ]);
  payload.expires_at = expiresAt.text;
  payload.assets = { maidata_url: maidata, track_url: track, background_url: background, video_url: video };
  return payload;
}

export async function checkPreviewAssets(assets: Record<string, unknown>): Promise<void> {
  if (getObjectStore().backend !== "r2") return;
  for (const name of ["maidata_url", "track_url", "background_url"]) {
    const url = String(assets[name] ?? "");
    if (!URL.canParse(url) || new URL(url).protocol !== "https:") throw new Error(`${name} must be an https URL`);
    const response = await fetch(url, { headers: { range: "bytes=0-0" }, signal: AbortSignal.timeout(15_000) });
    await response.body?.cancel();
    if (response.status !== 200 && response.status !== 206) throw new Error(`${name} returned HTTP ${response.status}`);
  }
}

export async function chartPreviewManifest(db: Database, chart: Row, baseUrl: string) {
  if (chart.source_submission_id == null) throw new ApiError(409, "该谱面没有可用的投稿源文件");
  const sourceType = chart.source_submission_type === "admin" ? "admin_archive" : "submission";
  const table = sourceType === "admin_archive" ? "admin_guess_archives" : "submissions";
  const source = getRow(db, `SELECT id, storage_path FROM ${table} WHERE id = ? AND event_id = ?`, chart.source_submission_id, chart.event_id);
  if (!source) throw new ApiError(404, "谱面不存在");
  const parsedSlot = Number.parseInt(String(chart.source_level_slot), 10);
  const slot = Number.isInteger(parsedSlot) ? parsedSlot : null;
  const bundle = preparePreviewManifest(db, { eventId: Number(chart.event_id), sourceType, sourceId: Number(source.id), sourceStoragePath: String(source.storage_path) });
  const manifest = await manifestPayload(db, bundle, baseUrl, slot);
  manifest.levels = (manifest.levels as Array<{ slot: number }>).filter((level) => slot != null && level.slot === slot);
  return manifest;
}
