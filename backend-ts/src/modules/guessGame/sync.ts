import { mkdirSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import type { Database } from "bun:sqlite";
import { getSettings } from "../../core/config.ts";
import { ApiError } from "../../core/errors.ts";
import { utcNowSqlite } from "../../core/time.ts";
import { allRows, getRow, transaction, type Row } from "../../db/client.ts";
import { deleteCoverPaths, ensureCoverThumbnail } from "../assets/sync.ts";
import { deletePreviewBundle, preparePreviewManifest } from "../preview/service.ts";
import { recordSources } from "../realtime/outbox.ts";
import { drainStorageDeletions, enqueueChartStorageDeletion, enqueueStorageDeletion, extractedObjectKeys, isExtractedStorage, prepareStoredChart, storePreparedChart, writeChartZip } from "../storage/chartStorage.ts";
import { getObjectStore } from "../storage/objectStorage.ts";
import { ArchiveParseError, prepareArchive, type ParsedArchive } from "./importer.ts";

export type SyncResult = { created: number; updated: number; deleted: number; newCoverPath: string; staleCoverPaths: string[] };

export function normalizeGroupKey(title: string, author: string): string {
  return `${title.trim().toLowerCase()}||${author.trim().toLowerCase()}`;
}

function writeCover(parsed: ParsedArchive): string {
  if (!parsed.coverBytes) return "";
  const name = `${crypto.randomUUID().replaceAll("-", "")}${parsed.coverSuffix || ".jpg"}`;
  const dir = join(getSettings().assetsDir, "guess-covers");
  mkdirSync(dir, { recursive: true });
  const target = join(dir, name);
  const temporary = join(dir, `.${crypto.randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, parsed.coverBytes);
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
  return `/api/v1/assets/guess-covers/${name}`;
}

function replaceIssues(db: Database, eventId: number, sourceType: string, sourceId: number, fileName: string, issues: Array<{ issueType: string; message: string }>, matchType = sourceType) {
  transaction(db, () => {
    db.query("DELETE FROM import_issues WHERE event_id = ? AND source_type = ? AND source_id = ?").run(eventId, matchType, sourceId);
    const now = utcNowSqlite();
    for (const issue of issues) {
      db.query(
        "INSERT INTO import_issues (event_id, source_type, source_id, file_name, issue_type, message, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(eventId, sourceType, sourceId, fileName, issue.issueType, issue.message.slice(0, 500), now, now);
    }
  });
}

/**
 * Sync guess charts for one source. Cover files are written immediately; callers that own an
 * outer transaction should use `withCoverCleanup` so files follow the commit outcome.
 */
export function syncParsedSource(
  db: Database,
  options: {
    eventId: number;
    sourceType: string;
    sourceId: number;
    fileName: string;
    storagePath: string;
    parsed: ParsedArchive;
    isSelfSelected?: boolean | null;
    matchSourceType?: string | null;
  },
): SyncResult {
  const { eventId, sourceType, sourceId, parsed } = options;
  const matchType = options.matchSourceType || sourceType;
  const charts = allRows(db, "SELECT * FROM guess_charts WHERE event_id = ? AND source_submission_type = ? AND source_submission_id = ? ORDER BY id", eventId, matchType, sourceId);
  replaceIssues(db, eventId, sourceType, sourceId, options.fileName, parsed.warnings ?? [], matchType);
  const newCoverPath = writeCover(parsed);
  const result: SyncResult = {
    created: 0,
    updated: 0,
    deleted: 0,
    newCoverPath,
    staleCoverPaths: [...new Set(charts.map((chart) => String(chart.cover_path || "")).filter((path) => path && path !== newCoverPath))],
  };
  try {
    const selfSelected = options.isSelfSelected ?? charts.some((chart) => Boolean(chart.is_self_selected));
    const bySlot = new Map<string, Row>();
    for (const chart of charts) {
      const slot = String(chart.source_level_slot);
      if (bySlot.has(slot)) {
        db.query("DELETE FROM guess_charts WHERE id = ?").run(chart.id);
        result.deleted += 1;
      } else {
        bySlot.set(slot, chart);
      }
    }
    const groupKey = normalizeGroupKey(parsed.title, parsed.author);
    const lane = ["normal", "j", "exhibition"].includes(sourceType) ? sourceType : "normal";
    const now = utcNowSqlite();
    const active = new Set<string>();
    for (const level of parsed.levels) {
      active.add(level.slot);
      const values = {
        title: parsed.title,
        author: parsed.author,
        designer: level.designer,
        level: level.level,
        lane,
        guess_group_key: groupKey,
        source_submission_type: sourceType,
        source_submission_id: sourceId,
        source_level_slot: level.slot,
        cover_path: newCoverPath,
        storage_path: options.storagePath,
        is_self_selected: selfSelected ? 1 : 0,
      };
      const columns = Object.keys(values);
      const params = Object.values(values);
      const chart = bySlot.get(level.slot);
      if (!chart) {
        db.query(`INSERT INTO guess_charts (event_id, plays, ${columns.join(", ")}, created_at, updated_at) VALUES (?, 0, ${columns.map(() => "?").join(", ")}, ?, ?)`).run(
          eventId,
          ...params,
          now,
          now,
        );
        result.created += 1;
      } else if (Object.entries(values).some(([key, value]) => chart[key] !== value)) {
        db.query(`UPDATE guess_charts SET ${columns.map((column) => `${column} = ?`).join(", ")}, updated_at = ? WHERE id = ?`).run(...params, now, chart.id);
        result.updated += 1;
      }
    }
    for (const [slot, chart] of bySlot) {
      if (active.has(slot)) continue;
      db.query("DELETE FROM guess_charts WHERE id = ?").run(chart.id);
      result.deleted += 1;
    }
  } catch (error) {
    if (newCoverPath) deleteCoverPaths([newCoverPath]);
    throw error;
  }
  return result;
}

/** Commit a transaction that syncs charts and keep cover files consistent with its outcome. */
export function withCoverCleanup<T>(db: Database, fn: (track: (result: SyncResult) => SyncResult) => T): T {
  const results: SyncResult[] = [];
  let value: T;
  try {
    value = transaction(db, () =>
      fn((result) => {
        results.push(result);
        return result;
      }),
    );
  } catch (error) {
    deleteCoverPaths(results.map((result) => result.newCoverPath).filter(Boolean));
    throw error;
  }
  const active = new Set(results.map((result) => result.newCoverPath));
  deleteCoverPaths(results.flatMap((result) => result.staleCoverPaths).filter((path) => !active.has(path)));
  for (const path of active) {
    if (!path) continue;
    void ensureCoverThumbnail(join(getSettings().assetsDir, "guess-covers", path.slice(path.lastIndexOf("/") + 1))).catch(() => undefined);
  }
  return value;
}

export function deleteSourceCharts(db: Database, eventId: number, sourceType: string, sourceId: number): { deleted: number; coverPaths: string[] } {
  const charts = allRows(db, "SELECT cover_path FROM guess_charts WHERE event_id = ? AND source_submission_type = ? AND source_submission_id = ?", eventId, sourceType, sourceId);
  db.query("DELETE FROM guess_charts WHERE event_id = ? AND source_submission_type = ? AND source_submission_id = ?").run(eventId, sourceType, sourceId);
  db.query("DELETE FROM import_issues WHERE event_id = ? AND source_type = ? AND source_id = ?").run(eventId, sourceType, sourceId);
  return { deleted: charts.length, coverPaths: [...new Set(charts.map((chart) => String(chart.cover_path || "")).filter(Boolean))] };
}

async function writeLegacyPublicPackage(eventId: number, submissionId: number, storagePath: string): Promise<{ key: string; size: number }> {
  const dir = mkdtempSync(join(tmpdir(), "zppz-public-"));
  try {
    const target = join(dir, "public.zip");
    await writeChartZip(target, storagePath, "public");
    const key = `uploads/events/${eventId}/public/submission-${submissionId}-${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}.zip`;
    await getObjectStore().putFile(key, target, "application/zip");
    return { key, size: statSync(target).size };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function rebuildEventCharts(db: Database, eventId: number) {
  const submissions = allRows(db, "SELECT * FROM submissions WHERE event_id = ? ORDER BY id", eventId);
  const jTrack = allRows(db, "SELECT * FROM j_track_submissions WHERE event_id = ? ORDER BY id", eventId);
  const archives = allRows(db, "SELECT * FROM admin_guess_archives WHERE event_id = ? ORDER BY id", eventId);
  const sources: Array<{ sourceType: string; row: Row; submission: boolean }> = [
    ...submissions.map((row) => ({ sourceType: ["normal", "j", "exhibition"].includes(String(row.track)) ? String(row.track) : "normal", row, submission: true })),
    ...jTrack.map((row) => ({ sourceType: "j", row, submission: false })),
    ...archives.map((row) => ({ sourceType: "admin", row, submission: false })),
  ];
  const result = { message: "投稿解析完成", scanned: sources.length, created: 0, updated: 0, deleted: 0, issues: 0 };
  const active = new Set(sources.map((item) => `${item.sourceType}:${item.row.id}`));

  for (const { sourceType, row, submission } of sources) {
    const storagePath = String(row.storage_path);
    const fileName = String(row.file_name ?? "");
    const sourceId = Number(row.id);
    const dir = mkdtempSync(join(tmpdir(), "zppz-rebuild-"));
    let parsed: ParsedArchive;
    let legacyPackage: { key: string; size: number } | null = null;
    try {
      parsed = (await prepareStoredChart(storagePath, dir, fileName)).parsed;
      if (submission && !isExtractedStorage(storagePath) && !row.public_storage_path) {
        legacyPackage = await writeLegacyPublicPackage(eventId, sourceId, storagePath);
      }
    } catch (error) {
      const message = error instanceof ArchiveParseError ? error.message : "投稿文件不存在";
      replaceIssues(db, eventId, sourceType, sourceId, fileName, [{ issueType: "archive_parse_failed", message }]);
      continue;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    try {
      const sync = withCoverCleanup(db, (track) => {
        if (submission) {
          const now = utcNowSqlite();
          db.query("UPDATE submissions SET track_duration_seconds = ?, updated_at = ? WHERE id = ?").run(parsed.trackDurationSeconds, now, sourceId);
          if (isExtractedStorage(storagePath)) {
            db.query("UPDATE submissions SET public_storage_path = NULL, public_file_size = NULL, public_package_status = 'ready', public_package_message = '' WHERE id = ?").run(sourceId);
          } else if (legacyPackage) {
            db.query("UPDATE submissions SET public_storage_path = ?, public_package_status = 'ready', public_package_message = '' WHERE id = ?").run(legacyPackage.key, sourceId);
          }
        }
        return track(syncParsedSource(db, { eventId, sourceType, sourceId, fileName, storagePath, parsed, isSelfSelected: sourceType !== "admin" && row.source_kind === "self" }));
      });
      result.created += sync.created;
      result.updated += sync.updated;
      result.deleted += sync.deleted;
    } catch (error) {
      if (legacyPackage) await getObjectStore().delete(legacyPackage.key).catch(() => undefined);
      throw error;
    }
  }

  const stale: string[] = [];
  transaction(db, () => {
    const sourced = allRows(
      db,
      "SELECT DISTINCT source_submission_type, source_submission_id FROM guess_charts WHERE event_id = ? AND source_submission_id IS NOT NULL AND source_submission_type IN ('normal','j','exhibition','admin')",
      eventId,
    );
    for (const chart of sourced) {
      if (active.has(`${chart.source_submission_type}:${chart.source_submission_id}`)) continue;
      const removed = deleteSourceCharts(db, eventId, String(chart.source_submission_type), Number(chart.source_submission_id));
      result.deleted += removed.deleted;
      stale.push(...removed.coverPaths);
    }
    for (const issue of allRows(db, "SELECT id, source_type, source_id FROM import_issues WHERE event_id = ? AND source_id IS NOT NULL", eventId)) {
      if (!active.has(`${issue.source_type}:${issue.source_id}`)) db.query("DELETE FROM import_issues WHERE id = ?").run(issue.id);
    }
    recordSources(db, "guess.state", ["GuessChart"]);
  });
  deleteCoverPaths(stale);
  result.issues = Number(getRow(db, "SELECT COUNT(*) AS n FROM import_issues WHERE event_id = ?", eventId)?.n ?? 0);
  return result;
}

/** Delete charts plus any source archive, preview and stored files no remaining chart uses. */
export async function deleteAdminCharts(db: Database, charts: Row[]): Promise<void> {
  const covers = new Set<string>();
  const storagePaths = new Set<string>();
  const sources = new Map<number, Row>();
  for (const chart of charts) {
    if (chart.cover_path) covers.add(String(chart.cover_path));
    if (chart.source_submission_id == null && chart.storage_path) storagePaths.add(String(chart.storage_path));
    if (chart.source_submission_type === "admin" && chart.source_submission_id != null) sources.set(Number(chart.source_submission_id), chart);
  }
  // Listing an extracted chart's objects is async, so resolve every candidate before the transaction.
  const objectKeys = new Map<string, string[]>();
  const candidates = charts.map((chart) => chart.storage_path);
  for (const sourceId of sources.keys()) candidates.push(getRow(db, "SELECT storage_path FROM admin_guess_archives WHERE id = ?", sourceId)?.storage_path);
  for (const path of candidates) if (path && !objectKeys.has(String(path))) objectKeys.set(String(path), await extractedObjectKeys(String(path)));
  transaction(db, () => {
    for (const chart of charts) db.query("DELETE FROM guess_charts WHERE id = ?").run(chart.id);
    for (const path of [...covers]) if (getRow(db, "SELECT id FROM guess_charts WHERE cover_path = ? LIMIT 1", path)) covers.delete(path);
    for (const path of [...storagePaths]) if (getRow(db, "SELECT id FROM guess_charts WHERE storage_path = ? LIMIT 1", path)) storagePaths.delete(path);
    for (const [sourceId, chart] of sources) {
      if (getRow(db, "SELECT id FROM guess_charts WHERE source_submission_type = 'admin' AND source_submission_id = ? LIMIT 1", sourceId)) continue;
      const eventId = Number(chart.event_id);
      const archive = getRow(db, "SELECT storage_path FROM admin_guess_archives WHERE id = ?", sourceId);
      deletePreviewBundle(db, eventId, "admin_archive", sourceId);
      const path = String(archive?.storage_path ?? chart.storage_path ?? "");
      if (path) storagePaths.add(path);
      db.query("DELETE FROM admin_guess_archives WHERE id = ?").run(sourceId);
      db.query("DELETE FROM import_issues WHERE event_id = ? AND source_type = 'admin' AND source_id = ?").run(eventId, sourceId);
    }
    for (const path of storagePaths) for (const key of objectKeys.get(path) ?? [path]) enqueueStorageDeletion(db, key);
    recordSources(db, "guess.state", ["GuessChart"]);
  });
  deleteCoverPaths(covers);
  await drainStorageDeletions(db);
}

export async function importAdminArchive(db: Database, eventId: number, uploaderId: number, file: File): Promise<number> {
  const fileName = basename((file.name || "upload").replaceAll("\\", "/"));
  const suffix = extname(fileName).toLowerCase();
  const settings = getSettings();
  if (!settings.allowedExtensions.has(suffix.replace(/^\./, ""))) throw new ApiError(400, `不支持的文件类型：${suffix.slice(1) || "无扩展名"}`);
  if (file.size > settings.maxUploadMb * 1024 * 1024) throw new ApiError(413, `文件不能超过 ${settings.maxUploadMb} MB`);
  const dir = mkdtempSync(join(tmpdir(), "zppz-admin-import-"));
  let archiveId: number | null = null;
  let storagePath = "";
  try {
    const archivePath = join(dir, `upload${suffix}`);
    await Bun.write(archivePath, file);
    const prepared = await prepareArchive(archivePath, join(dir, "assets"));
    const now = utcNowSqlite();
    archiveId = Number(
      db.query("INSERT INTO admin_guess_archives (event_id, uploaded_by_id, file_name, storage_path, file_size, created_at, updated_at) VALUES (?, ?, ?, '', ?, ?, ?)").run(eventId, uploaderId, fileName, file.size, now, now).lastInsertRowid,
    );
    const id = archiveId;
    storagePath = await storePreparedChart({ eventId, sourceKind: "admin", sourceId: id, originalFileName: fileName, prepared });
    withCoverCleanup(db, (track) => {
      db.query("UPDATE admin_guess_archives SET storage_path = ?, updated_at = ? WHERE id = ?").run(storagePath, now, id);
      track(syncParsedSource(db, { eventId, sourceType: "admin", sourceId: id, fileName, storagePath, parsed: prepared.parsed, isSelfSelected: false }));
      recordSources(db, "guess.state", ["GuessChart"]);
    });
    if (settings.previewEnabled) {
      // Build preview after the import response so ESA's 30s origin timeout
      // does not hide a chart that is already stored.
      preparePreviewManifest(db, { eventId, sourceType: "admin_archive", sourceId: id, sourceStoragePath: storagePath, force: true });
    }
    return id;
  } catch (error) {
    const committed = archiveId != null && getRow(db, "SELECT id FROM guess_charts WHERE source_submission_type = 'admin' AND source_submission_id = ? LIMIT 1", archiveId);
    if (archiveId != null && !committed) {
      db.query("DELETE FROM admin_guess_archives WHERE id = ?").run(archiveId);
      if (storagePath) await enqueueChartStorageDeletion(db, storagePath);
    }
    if (error instanceof ArchiveParseError) throw new ApiError(400, error.message);
    throw error;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
