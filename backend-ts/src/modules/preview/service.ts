import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import type { Database } from "bun:sqlite";
import { getSettings } from "../../core/config.ts";
import { formatNaiveJson, utcNowSqlite } from "../../core/time.ts";
import { isExtractedStorage, loadManifest, materializedMembers } from "../storage/chartStorage.ts";
import { getObjectStore, materializedObject } from "../storage/objectStorage.ts";
import { extractAllArchiveMembers, prepareArchive } from "../guessGame/importer.ts";
import { signPreviewToken } from "./tokens.ts";

function loadBundle(db: Database, options: { eventId: number; sourceType: string; sourceId: number }) {
  return db
    .query("SELECT * FROM preview_bundles WHERE event_id = ? AND source_type = ? AND source_id = ?")
    .get(options.eventId, options.sourceType, options.sourceId) as Record<string, unknown> | null;
}

function createProcessingBundle(
  db: Database,
  options: { eventId: number; sourceType: string; sourceId: number; sourceStoragePath: string; force?: boolean },
) {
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

async function failPreview(db: Database, options: { eventId: number; sourceType: string; sourceId: number }, message: string) {
  db.query(
    "UPDATE preview_bundles SET status = 'failed', error_code = ?, error_message = ?, maidata_key = NULL, track_key = NULL, background_key = NULL, video_key = NULL, maidata_mime = NULL, track_mime = NULL, background_mime = NULL, video_mime = NULL, updated_at = ? WHERE event_id = ? AND source_type = ? AND source_id = ?",
  ).run("preview_build_failed", message, utcNowSqlite(), options.eventId, options.sourceType, options.sourceId);
}

async function rebuildPreview(
  db: Database,
  options: { eventId: number; sourceType: string; sourceId: number; sourceStoragePath: string },
) {
  if (!getSettings().previewEnabled) {
    await failPreview(db, options, "预览素材生成失败，请重新生成");
    return;
  }
  await buildPreview(db, options);
}

export function preparePreviewManifest(
  db: Database,
  options: { eventId: number; sourceType: string; sourceId: number; sourceStoragePath: string; force?: boolean },
) {
  const { bundle, shouldBuild } = createProcessingBundle(db, options);
  if (shouldBuild) {
    setTimeout(() => {
      void rebuildPreview(db, options);
    }, 0);
  }
  return bundle;
}

export async function ensurePreviewBundle(
  db: Database,
  options: { eventId: number; sourceType: string; sourceId: number; sourceStoragePath: string; force?: boolean },
) {
  const { shouldBuild } = createProcessingBundle(db, options);
  if (shouldBuild || loadBundle(db, options)?.status === "processing") {
    await rebuildPreview(db, options);
  }
  return loadBundle(db, options)!;
}

async function buildPreview(
  db: Database,
  options: { eventId: number; sourceType: string; sourceId: number; sourceStoragePath: string },
) {
  const store = getObjectStore();
  const prefix = `${options.sourceType === "submission" ? "submission" : "admin-archive"}/${options.sourceId}/preview/${crypto.randomUUID().replaceAll("-", "")}`;
  try {
    let files: Record<string, string> = {};
    let cleanup: () => void = () => undefined;
    if (isExtractedStorage(options.sourceStoragePath)) {
      const manifest = await loadManifest(options.sourceStoragePath);
      const materialized = await materializedMembers(manifest);
      files = {};
      for (const [output, member] of manifest.publicFiles) {
        if (materialized.files[member]) files[output] = materialized.files[member]!;
      }
      cleanup = materialized.cleanup;
    } else {
      const suffix = options.sourceStoragePath.includes(".") ? options.sourceStoragePath.slice(options.sourceStoragePath.lastIndexOf(".")) : "";
      const object = await materializedObject(options.sourceStoragePath, suffix);
      const dir = resolve(getSettings().dataDir, "tmp", crypto.randomUUID());
      mkdirSync(dir, { recursive: true });
      const prepared = await prepareArchive(object.path, dir);
      files = prepared.files;
      cleanup = () => {
        object.cleanup();
      };
      void extractAllArchiveMembers;
    }
    const put = async (name: string, mime: string) => {
      if (!files[name]) return null;
      const key = `${prefix}/${name}`;
      await store.putFile(key, files[name]!, mime);
      return key;
    };
    const maidata = await put("maidata.txt", "text/plain; charset=utf-8");
    const trackName = files["track.mp3"] ? "track.mp3" : files["track.ogg"] ? "track.ogg" : "";
    const track = trackName ? await put(trackName, trackName.endsWith(".ogg") ? "audio/ogg" : "audio/mpeg") : null;
    const bgName = ["bg.jpg", "bg.png", "bg.webp"].find((name) => files[name]);
    const background = bgName ? await put(bgName, bgName.endsWith(".png") ? "image/png" : bgName.endsWith(".webp") ? "image/webp" : "image/jpeg") : null;
    const videoName = ["bg.mp4", "mv.mp4", "pv.mp4"].find((name) => files[name]);
    const video = videoName ? await put(videoName, "video/mp4") : null;
    cleanup();
    db.query(
      `UPDATE preview_bundles SET status = 'ready', maidata_key = ?, track_key = ?, background_key = ?, video_key = ?,
       maidata_mime = 'text/plain; charset=utf-8', track_mime = ?, background_mime = ?, video_mime = ?, video_status = ?, error_message = '', updated_at = ?
       WHERE event_id = ? AND source_type = ? AND source_id = ?`,
    ).run(
      maidata,
      track,
      background,
      video,
      trackName.endsWith(".ogg") ? "audio/ogg" : "audio/mpeg",
      bgName?.endsWith(".png") ? "image/png" : bgName?.endsWith(".webp") ? "image/webp" : "image/jpeg",
      video ? "video/mp4" : null,
      video ? "ready" : "none",
      utcNowSqlite(),
      options.eventId,
      options.sourceType,
      options.sourceId,
    );
  } catch (error) {
    db.query("UPDATE preview_bundles SET status = 'failed', error_code = ?, error_message = ?, updated_at = ? WHERE event_id = ? AND source_type = ? AND source_id = ?").run(
      "preview_build_failed",
      String(error instanceof Error ? error.message : error).slice(0, 500),
      utcNowSqlite(),
      options.eventId,
      options.sourceType,
      options.sourceId,
    );
  }
}

function previewExpiry(ttlSeconds: number): { text: string; date: Date } {
  const now = utcNowSqlite();
  const parsed = new Date(`${now.replace(" ", "T")}Z`);
  const expires = new Date(parsed.getTime() + ttlSeconds * 1000);
  const fraction = (now.includes(".") ? now.slice(now.indexOf(".") + 1) : "000000").padEnd(6, "0").slice(0, 6);
  const sqlite = `${expires.toISOString().slice(0, 19).replace("T", " ")}.${fraction}`;
  return { text: formatNaiveJson(sqlite) ?? sqlite.replace(" ", "T"), date: expires };
}

export function manifestPayload(db: Database, bundle: Record<string, unknown>, baseUrl: string, selectedLevelSlot: number | null = null) {
  const settings = getSettings();
  const levels = (
    db
      .query(
        "SELECT source_level_slot, level FROM guess_charts WHERE event_id = ? AND source_submission_id = ? ORDER BY source_level_slot",
      )
      .all(bundle.event_id as number, bundle.source_id as number) as Array<{ source_level_slot: string; level: string }>
  )
    .map((row) => {
      const slot = Number(row.source_level_slot);
      return Number.isInteger(slot) && slot >= 1 && slot <= 7 ? { slot, difficulty_index: slot - 1, level: row.level } : null;
    })
    .filter(Boolean);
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
  const assetUrl = (key: unknown, mime: unknown) => {
    if (!key || !mime) return null;
    return `${baseUrl}${settings.apiPrefix}/preview-assets/${signPreviewToken(String(key), String(mime), expiresAt.date)}`;
  };
  payload.expires_at = expiresAt.text;
  payload.assets = {
    maidata_url: assetUrl(bundle.maidata_key, bundle.maidata_mime),
    track_url: assetUrl(bundle.track_key, bundle.track_mime),
    background_url: assetUrl(bundle.background_key, bundle.background_mime),
    video_url: bundle.video_status === "ready" ? assetUrl(bundle.video_key, bundle.video_mime) : null,
  };
  return payload;
}
