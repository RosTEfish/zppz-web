import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import type { Database } from "bun:sqlite";
import { ArchiveParseError, prepareArchive, type PreparedArchive } from "../guessGame/importer.ts";
import { getObjectStore, materializedObject } from "./objectStorage.ts";
import { safeDownloadName } from "./downloads.ts";
import { utcNowSqlite } from "../../core/time.ts";

export const MANIFEST_NAME = "manifest.json";
const EXTRACTED_SCHEMA = 1;
const STORED_MEDIA_SUFFIXES = new Set([".mp3", ".ogg", ".jpg", ".jpeg", ".png", ".webp", ".mp4"]);
const REBUILT_ARCHIVE_SUFFIXES = new Set([".7z", ".rar"]);

export type ChartMember = { name: string; size: number; key: string };
export type ChartManifest = {
  originalFileName: string;
  members: ChartMember[];
  publicFiles: Array<[string, string]>;
  storagePath: string;
  prefix: string;
};

export function isExtractedStorage(storagePath: string | null | undefined): boolean {
  return Boolean(storagePath) && String(storagePath).replaceAll("\\", "/").endsWith(`/${MANIFEST_NAME}`);
}

export function needsGeneratedOriginalZip(storagePath: string | null | undefined, fileName = ""): boolean {
  if (isExtractedStorage(storagePath)) return true;
  const suffix = extname(fileName || storagePath || "").toLowerCase() || extname(storagePath || "").toLowerCase();
  return REBUILT_ARCHIVE_SUFFIXES.has(suffix);
}

export function zipDownloadName(originalFileName: string, fallback = "chart.zip"): string {
  const stem = (originalFileName || fallback).replace(/\.[^.]+$/, "") || fallback.replace(/\.[^.]+$/, "");
  return safeDownloadName(`${stem}.zip`, fallback);
}

export function filesPrefix(eventId: number, sourceKind: string, sourceId: number, version: string): string {
  if (sourceKind === "admin") return `events/${eventId}/admin-guess/${sourceId}/files/${version}`;
  return `events/${eventId}/submissions/${sourceId}/files/${version}`;
}

export function memberObjectKey(prefix: string, memberName: string): string {
  return `${prefix}/members/${memberName}`;
}

export async function loadManifest(storagePath: string): Promise<ChartManifest> {
  if (!isExtractedStorage(storagePath)) throw new ArchiveParseError("投稿尚未迁移为解压文件");
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse((await getObjectStore().getBytes(storagePath)).toString("utf8")) as Record<string, unknown>;
  } catch {
    throw new ArchiveParseError("谱面文件清单无法读取");
  }
  if (!payload || Number(payload.schema ?? 0) !== EXTRACTED_SCHEMA) throw new ArchiveParseError("谱面文件清单无效");
  const prefix = storagePath.replace(/\/[^/]+$/, "");
  const members: ChartMember[] = [];
  for (const item of (payload.members as Array<Record<string, unknown>>) ?? []) {
    const name = String(item.name ?? "");
    if (!name) throw new ArchiveParseError("谱面文件清单无效");
    members.push({ name, size: Number(item.size ?? 0), key: String(item.key || memberObjectKey(prefix, name)) });
  }
  const publicFiles = ((payload.public_files as Array<Record<string, unknown>>) ?? [])
    .filter((item) => item.output_name && item.member_name)
    .map((item) => [String(item.output_name), String(item.member_name)] as [string, string]);
  return {
    originalFileName: String(payload.original_file_name || "chart.zip"),
    members,
    publicFiles,
    storagePath,
    prefix,
  };
}

export async function verifyExtractedChart(storagePath: string): Promise<ChartManifest> {
  const manifest = await loadManifest(storagePath);
  const store = getObjectStore();
  const names = new Set(manifest.members.map((item) => item.name));
  const required = new Set(manifest.publicFiles.map((item) => item[1]));
  if ([...required].some((name) => !names.has(name))) throw new ArchiveParseError("解压文件不完整");
  if (![...names].some((name) => basename(name).toLowerCase() === "maidata.txt")) throw new ArchiveParseError("解压文件缺少 maidata.txt");
  for (const member of manifest.members) {
    try {
      const info = await store.head(member.key);
      if (info.size !== member.size) throw new ArchiveParseError(`解压文件大小不一致: ${member.name}`);
    } catch (error) {
      if (error instanceof ArchiveParseError) throw error;
      throw new ArchiveParseError(`解压文件缺失: ${member.name}`);
    }
  }
  return manifest;
}

export async function storePreparedChart(options: {
  eventId: number;
  sourceKind: string;
  sourceId: number;
  originalFileName: string;
  prepared: PreparedArchive;
}): Promise<string> {
  if (!Object.keys(options.prepared.members).length) throw new ArchiveParseError("压缩包成员尚未完整解压");
  const version = crypto.randomUUID().replaceAll("-", "");
  const prefix = filesPrefix(options.eventId, options.sourceKind, options.sourceId, version);
  const store = getObjectStore();
  const created: string[] = [];
  const membersPayload = [];
  try {
    for (const [name, path] of Object.entries(options.prepared.members).sort(([a], [b]) => a.localeCompare(b))) {
      const key = memberObjectKey(prefix, name);
      await store.putFile(key, path, "application/octet-stream");
      created.push(key);
      membersPayload.push({ name, size: statSync(path).size, key });
    }
    const publicFiles = options.prepared.parsed.publicFiles.map((item) => ({
      output_name: item.outputName,
      member_name: item.memberName,
    }));
    const manifestKey = `${prefix}/${MANIFEST_NAME}`;
    await store.putBytes(
      manifestKey,
      JSON.stringify({
        schema: EXTRACTED_SCHEMA,
        original_file_name: options.originalFileName,
        members: membersPayload,
        public_files: publicFiles,
      }),
      "application/json",
    );
    created.push(manifestKey);
    await verifyExtractedChart(manifestKey);
    return manifestKey;
  } catch (error) {
    for (const key of created) {
      try {
        await store.delete(key);
      } catch {
        // rollback is best-effort
      }
    }
    throw error;
  }
}

export async function migrateLegacyChart(options: {
  eventId: number;
  sourceKind: string;
  sourceId: number;
  storagePath: string;
  originalFileName: string;
}): Promise<string> {
  if (isExtractedStorage(options.storagePath)) {
    await verifyExtractedChart(options.storagePath);
    return options.storagePath;
  }
  const suffix = extname(options.storagePath).toLowerCase() || extname(options.originalFileName).toLowerCase();
  const archive = await materializedObject(options.storagePath, suffix);
  const directory = mkdtempSync(join(tmpdir(), "zppz-migrate-chart-"));
  try {
    const prepared = await prepareArchive(archive.path, join(directory, "assets"));
    return await storePreparedChart({
      eventId: options.eventId,
      sourceKind: options.sourceKind,
      sourceId: options.sourceId,
      originalFileName: options.originalFileName,
      prepared,
    });
  } finally {
    archive.cleanup();
    rmSync(directory, { recursive: true, force: true });
  }
}

export async function extractedObjectKeys(storagePath: string | null | undefined): Promise<string[]> {
  if (!storagePath) return [];
  if (!isExtractedStorage(storagePath)) return [storagePath];
  const prefix = `${storagePath.replace(/\/[^/]+$/, "")}/`;
  const keys = await getObjectStore().listKeys(prefix);
  if (!keys.includes(storagePath)) keys.push(storagePath);
  return keys;
}

export function enqueueStorageDeletion(db: Database, key: string | null | undefined): void {
  if (!key) return;
  const existing = db.query("SELECT id FROM storage_deletions WHERE object_key = ?").get(key);
  if (existing) return;
  const now = utcNowSqlite();
  db.query("INSERT INTO storage_deletions (object_key, attempts, last_error, created_at, updated_at) VALUES (?, 0, '', ?, ?)").run(key, now, now);
}

export async function enqueueChartStorageDeletion(db: Database, storagePath: string | null | undefined, publicStoragePath?: string | null): Promise<void> {
  for (const key of await extractedObjectKeys(storagePath)) enqueueStorageDeletion(db, key);
  enqueueStorageDeletion(db, publicStoragePath);
}

export async function materializedMembers(manifest: ChartManifest): Promise<{ files: Record<string, string>; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), "zppz-members-"));
  const files: Record<string, string> = {};
  const store = getObjectStore();
  for (const member of manifest.members) {
    const target = join(dir, member.name);
    mkdirSync(join(target, ".."), { recursive: true });
    await store.downloadTo(member.key, target);
    files[member.name] = target;
  }
  return {
    files,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export function memberCompressStored(memberName: string): boolean {
  return STORED_MEDIA_SUFFIXES.has(extname(memberName).toLowerCase());
}

export async function buildChartZip(storagePath: string, style: "original" | "public"): Promise<Buffer> {
  const { buildZip } = await import("./downloads.ts");
  const { buildPublicPackage } = await import("../guessGame/importer.ts");
  if (!isExtractedStorage(storagePath)) throw new ArchiveParseError("投稿尚未迁移为解压文件");
  const manifest = await loadManifest(storagePath);
  const materialized = await materializedMembers(manifest);
  try {
    if (style === "original") {
      const entries = manifest.members.map((member) => ({
        name: member.name,
        data: readFileSync(materialized.files[member.name]!),
        stored: memberCompressStored(member.name),
      }));
      return await buildZip(entries);
    }
    const files: Record<string, string> = {};
    for (const [output, member] of manifest.publicFiles) {
      if (materialized.files[member]) files[output] = materialized.files[member]!;
    }
    const dir = mkdtempSync(join(tmpdir(), "zppz-public-"));
    const target = join(dir, "chart.zip");
    try {
      await buildPublicPackage(target, files);
      return readFileSync(target);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    materialized.cleanup();
  }
}
