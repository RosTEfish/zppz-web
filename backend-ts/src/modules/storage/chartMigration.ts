/** Deliberate, resumable migration from stored archives to extracted chart files. */

import type { Database } from "bun:sqlite";
import { getSettings } from "../../core/config.ts";
import { ensurePreviewBundle } from "../preview/service.ts";
import { drainStorageDeletions } from "../submissions/processing.ts";
import {
  enqueueStorageDeletion,
  extractedObjectKeys,
  isExtractedStorage,
  migrateLegacyChart,
  verifyExtractedChart,
} from "./chartStorage.ts";
import { getObjectStore } from "./objectStorage.ts";

const LEGACY_RECORD_NAME = "legacy.json";

export type ChartMigrationResult = {
  scanned: number;
  migrated: number;
  already_extracted: number;
  skipped: number;
  failed: number;
  deleted_sources: number;
  errors: string[];
};

function emptyResult(): ChartMigrationResult {
  return {
    scanned: 0,
    migrated: 0,
    already_extracted: 0,
    skipped: 0,
    failed: 0,
    deleted_sources: 0,
    errors: [],
  };
}

export async function migrateExtractedCharts(
  db: Database,
  options: { dryRun?: boolean; limit?: number | null; eventId?: number | null } = {},
): Promise<ChartMigrationResult> {
  const result = emptyResult();
  let remaining = options.limit ?? null;
  const submissions = submissionRows(db, options.eventId ?? null);
  for (const row of submissions) {
    if (remaining != null && remaining <= 0) break;
    result.scanned += 1;
    remaining = remaining == null ? null : remaining - 1;
    await migrateOne(db, result, {
      eventId: Number(row.event_id),
      sourceKind: "submission",
      sourceId: Number(row.id),
      storagePath: String(row.storage_path ?? ""),
      originalFileName: String(row.file_name ?? ""),
      publicStoragePath: row.public_storage_path == null ? null : String(row.public_storage_path),
      previewSourceType: "submission",
      dryRun: Boolean(options.dryRun),
      apply: (newPath) => {
        db.query(
          `UPDATE submissions SET storage_path = ?, public_storage_path = NULL, public_file_size = NULL,
           public_package_status = CASE WHEN public_package_status = 'purged' THEN public_package_status ELSE 'ready' END,
           public_package_message = CASE WHEN public_package_status = 'purged' THEN public_package_message ELSE '' END
           WHERE id = ?`,
        ).run(newPath, row.id);
      },
    });
  }
  const archives = adminRows(db, options.eventId ?? null);
  for (const row of archives) {
    if (remaining != null && remaining <= 0) break;
    result.scanned += 1;
    remaining = remaining == null ? null : remaining - 1;
    await migrateOne(db, result, {
      eventId: Number(row.event_id),
      sourceKind: "admin",
      sourceId: Number(row.id),
      storagePath: String(row.storage_path ?? ""),
      originalFileName: String(row.file_name ?? ""),
      publicStoragePath: null,
      previewSourceType: "admin_archive",
      dryRun: Boolean(options.dryRun),
      apply: (newPath) => {
        db.query("UPDATE admin_guess_archives SET storage_path = ? WHERE id = ?").run(newPath, row.id);
      },
    });
  }
  return result;
}

function submissionRows(db: Database, eventId: number | null): Array<Record<string, unknown>> {
  if (eventId == null) return db.query("SELECT * FROM submissions ORDER BY id ASC").all() as Array<Record<string, unknown>>;
  return db.query("SELECT * FROM submissions WHERE event_id = ? ORDER BY id ASC").all(eventId) as Array<Record<string, unknown>>;
}

function adminRows(db: Database, eventId: number | null): Array<Record<string, unknown>> {
  if (eventId == null) return db.query("SELECT * FROM admin_guess_archives ORDER BY id ASC").all() as Array<Record<string, unknown>>;
  return db.query("SELECT * FROM admin_guess_archives WHERE event_id = ? ORDER BY id ASC").all(eventId) as Array<Record<string, unknown>>;
}

function legacyRecordKey(storagePath: string): string {
  return `${storagePath.replace(/\/[^/]+$/, "")}/${LEGACY_RECORD_NAME}`;
}

async function sourceExists(key: string | null | undefined): Promise<boolean> {
  if (!key) return false;
  try {
    await getObjectStore().head(key);
    return true;
  } catch {
    return false;
  }
}

async function writeLegacyRecord(storagePath: string, payload: Record<string, unknown>): Promise<void> {
  await getObjectStore().putBytes(legacyRecordKey(storagePath), JSON.stringify(payload), "application/json");
}

async function readLegacyRecord(storagePath: string): Promise<Record<string, unknown>> {
  const key = legacyRecordKey(storagePath);
  if (!(await sourceExists(key))) return {};
  try {
    const payload = JSON.parse((await getObjectStore().getBytes(key)).toString("utf8")) as unknown;
    return payload && typeof payload === "object" && !Array.isArray(payload) ? (payload as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function previewCopyKeys(db: Database, eventId: number, sourceType: string, sourceId: number): string[] {
  const bundle = db
    .query("SELECT maidata_key, track_key, background_key, video_key FROM preview_bundles WHERE event_id = ? AND source_type = ? AND source_id = ?")
    .get(eventId, sourceType, sourceId) as Record<string, unknown> | null;
  if (!bundle) return [];
  return [bundle.maidata_key, bundle.track_key, bundle.background_key, bundle.video_key]
    .map((key) => (key == null ? "" : String(key)))
    .filter((key) => key && key.replaceAll("\\", "/").includes("/preview/"));
}

async function leftoverKeys(options: {
  eventId: number;
  sourceKind: string;
  sourceId: number;
  storagePath: string;
  publicStoragePath: string | null;
  previewKeys: string[];
}): Promise<string[]> {
  const keys: string[] = [];
  if (options.storagePath && !isExtractedStorage(options.storagePath)) keys.push(options.storagePath);
  if (options.publicStoragePath) keys.push(options.publicStoragePath);
  keys.push(...options.previewKeys);
  const store = getObjectStore();
  if (options.sourceKind === "submission") {
    for (const prefix of [
      `events/${options.eventId}/submissions/${options.sourceId}/source/`,
      `events/${options.eventId}/submissions/${options.sourceId}/public/`,
      `events/${options.eventId}/preview/submission/${options.sourceId}/`,
    ]) {
      keys.push(...(await store.listKeys(prefix)));
    }
  } else {
    keys.push(...(await store.listKeys(`events/${options.eventId}/preview/admin-archive/${options.sourceId}/`)));
  }
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const key of keys) {
    const normalized = key.replaceAll("\\", "/");
    if (!key || seen.has(key) || isExtractedStorage(key) || normalized.includes("/files/")) continue;
    seen.add(key);
    unique.push(key);
  }
  return unique;
}

async function deleteVerifiedLeftovers(db: Database, keys: string[], extractedPath: string): Promise<number> {
  await verifyExtractedChart(extractedPath);
  let deleted = 0;
  const store = getObjectStore();
  for (const key of keys) {
    if (!(await sourceExists(key))) continue;
    try {
      await store.delete(key);
      deleted += 1;
    } catch {
      enqueueStorageDeletion(db, key);
    }
  }
  if (keys.length) await drainStorageDeletions();
  const recordKey = legacyRecordKey(extractedPath);
  if ((await sourceExists(recordKey)) && !(await anyExists(keys))) {
    try {
      await store.delete(recordKey);
    } catch {
      enqueueStorageDeletion(db, recordKey);
      await drainStorageDeletions();
    }
  }
  return deleted;
}

async function anyExists(keys: string[]): Promise<boolean> {
  for (const key of keys) {
    if (await sourceExists(key)) return true;
  }
  return false;
}

async function rebindPreview(
  db: Database,
  options: { eventId: number; sourceType: string; sourceId: number; storagePath: string },
): Promise<void> {
  if (!getSettings().previewEnabled) return;
  await ensurePreviewBundle(db, {
    eventId: options.eventId,
    sourceType: options.sourceType,
    sourceId: options.sourceId,
    sourceStoragePath: options.storagePath,
    force: true,
  });
  await drainStorageDeletions();
}

async function migrateOne(
  db: Database,
  result: ChartMigrationResult,
  options: {
    eventId: number;
    sourceKind: string;
    sourceId: number;
    storagePath: string;
    originalFileName: string;
    publicStoragePath: string | null;
    previewSourceType: string;
    dryRun: boolean;
    apply: (newPath: string) => void;
  },
): Promise<void> {
  const label = `${options.sourceKind}:${options.sourceId}`;
  try {
    if (isExtractedStorage(options.storagePath)) {
      await verifyExtractedChart(options.storagePath);
      const record = await readLegacyRecord(options.storagePath);
      let leftovers = await leftoverKeys({
        eventId: options.eventId,
        sourceKind: options.sourceKind,
        sourceId: options.sourceId,
        storagePath: String(record.legacy_storage_path || ""),
        publicStoragePath: String(record.legacy_public_storage_path || "") || null,
        previewKeys: previewCopyKeys(db, options.eventId, options.previewSourceType, options.sourceId),
      });
      if (options.dryRun) {
        result.already_extracted += 1;
        return;
      }
      await rebindPreview(db, {
        eventId: options.eventId,
        sourceType: options.previewSourceType,
        sourceId: options.sourceId,
        storagePath: options.storagePath,
      });
      leftovers = await leftoverKeys({
        eventId: options.eventId,
        sourceKind: options.sourceKind,
        sourceId: options.sourceId,
        storagePath: String(record.legacy_storage_path || ""),
        publicStoragePath: String(record.legacy_public_storage_path || "") || null,
        previewKeys: previewCopyKeys(db, options.eventId, options.previewSourceType, options.sourceId),
      });
      result.deleted_sources += await deleteVerifiedLeftovers(db, leftovers, options.storagePath);
      result.already_extracted += 1;
      return;
    }

    if (!options.storagePath || !(await sourceExists(options.storagePath))) {
      result.skipped += 1;
      result.errors.push(`${label}: 原始压缩包不存在，已跳过`);
      return;
    }
    if (options.dryRun) {
      result.migrated += 1;
      return;
    }

    const newPath = await migrateLegacyChart({
      eventId: options.eventId,
      sourceKind: options.sourceKind,
      sourceId: options.sourceId,
      storagePath: options.storagePath,
      originalFileName: options.originalFileName,
    });
    try {
      await verifyExtractedChart(newPath);
      await writeLegacyRecord(newPath, {
        legacy_storage_path: options.storagePath,
        legacy_public_storage_path: options.publicStoragePath,
      });
      options.apply(newPath);
    } catch (error) {
      for (const key of await extractedObjectKeys(newPath)) {
        try {
          await getObjectStore().delete(key);
        } catch {
          // rollback is best-effort
        }
      }
      throw error;
    }

    await rebindPreview(db, {
      eventId: options.eventId,
      sourceType: options.previewSourceType,
      sourceId: options.sourceId,
      storagePath: newPath,
    });
    const leftovers = await leftoverKeys({
      eventId: options.eventId,
      sourceKind: options.sourceKind,
      sourceId: options.sourceId,
      storagePath: options.storagePath,
      publicStoragePath: options.publicStoragePath,
      previewKeys: previewCopyKeys(db, options.eventId, options.previewSourceType, options.sourceId),
    });
    result.deleted_sources += await deleteVerifiedLeftovers(db, leftovers, newPath);
    result.migrated += 1;
  } catch (error) {
    result.failed += 1;
    result.errors.push(`${label}: ${error instanceof Error ? error.message : error}`);
  }
}
