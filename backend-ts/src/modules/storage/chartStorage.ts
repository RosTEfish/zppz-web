import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import type { Database } from "bun:sqlite";
import {
  ArchiveParseError,
  COVER_CONTENT_TYPES,
  defaultPublicFiles,
  detectCover,
  extractAllArchiveMembers,
  formatPublicMaidata,
  prepareArchive,
  prepareMembers,
  VIDEO_MEMBER_NAMES,
  type PreparedArchive,
} from "../guessGame/importer.ts";
import { getObjectStore, materializedObject } from "./objectStorage.ts";
import { safeDownloadName, tempFileDownloadResponse, writeZipFile } from "./downloads.ts";
import { utcNowSqlite } from "../../core/time.ts";
import { getDb } from "../../db/client.ts";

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
  const membersPayload: Array<{ name: string; size: number; key: string }> = [];
  try {
    const members = Object.entries(options.prepared.members).sort(([a], [b]) => a.localeCompare(b));
    await Promise.all(members.map(async ([name, path]) => {
      const key = memberObjectKey(prefix, name);
      await store.putFile(key, path, "application/octet-stream");
      created.push(key);
      membersPayload.push({ name, size: statSync(path).size, key });
    }));
    membersPayload.sort((a, b) => a.name.localeCompare(b.name));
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

export async function drainStorageDeletions(db: Database = getDb(), limit = 200): Promise<number> {
  const store = getObjectStore();
  const rows = db.query("SELECT id, object_key FROM storage_deletions ORDER BY id LIMIT ?").all(limit) as Array<{ id: number; object_key: string }>;
  let deleted = 0;
  for (const row of rows) {
    try {
      await store.delete(row.object_key);
      db.query("DELETE FROM storage_deletions WHERE id = ?").run(row.id);
      deleted += 1;
    } catch (error) {
      db.query("UPDATE storage_deletions SET attempts = attempts + 1, last_error = ?, updated_at = ? WHERE id = ?").run(
        String(error instanceof Error ? error.message : error).slice(0, 500),
        utcNowSqlite(),
        row.id,
      );
    }
  }
  return deleted;
}

let draining = false;
export function drainStorageDeletionsInBackground(db: Database = getDb()): void {
  if (draining) return;
  draining = true;
  void drainStorageDeletions(db)
    .catch((error) => console.error("Background object-storage cleanup failed", error))
    .finally(() => {
      draining = false;
    });
}

export async function deleteObjectOrQueue(db: Database, key: string): Promise<void> {
  try {
    await getObjectStore().delete(key);
  } catch {
    enqueueStorageDeletion(db, key);
  }
}

function memberTarget(root: string, name: string): string {
  const base = resolve(root);
  const target = resolve(base, name);
  if (!target.startsWith(`${base}/`)) throw new ArchiveParseError("压缩包包含不安全路径");
  mkdirSync(dirname(target), { recursive: true });
  return target;
}

export async function materializedMembers(manifest: ChartManifest): Promise<{ files: Record<string, string>; cleanup: () => void }> {
  const store = getObjectStore();
  const files: Record<string, string> = {};
  if (store.backend === "local") {
    for (const member of manifest.members) {
      const path = store.pathFor(member.key);
      if (!statSync(path, { throwIfNoEntry: false })?.isFile()) throw new ArchiveParseError(`解压文件缺失: ${member.name}`);
      files[member.name] = path;
    }
    return { files, cleanup: () => undefined };
  }
  const dir = mkdtempSync(join(tmpdir(), "zppz-members-"));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  try {
    for (const member of manifest.members) {
      const target = memberTarget(dir, member.name);
      await store.downloadTo(member.key, target);
      files[member.name] = target;
    }
  } catch (error) {
    cleanup();
    throw error;
  }
  return { files, cleanup };
}

export async function prepareStoredChart(storagePath: string, destination: string, fileName = ""): Promise<PreparedArchive> {
  if (!isExtractedStorage(storagePath)) {
    const suffix = extname(storagePath).toLowerCase() || extname(fileName).toLowerCase();
    const object = await materializedObject(storagePath, suffix);
    try {
      return await prepareArchive(object.path, destination);
    } finally {
      object.cleanup();
    }
  }
  const manifest = await verifyExtractedChart(storagePath);
  const materialized = await materializedMembers(manifest);
  try {
    const members: Record<string, string> = {};
    const root = join(destination, "members");
    mkdirSync(root, { recursive: true });
    for (const [name, source] of Object.entries(materialized.files)) {
      const target = memberTarget(root, name);
      copyFileSync(source, target);
      members[name] = target;
    }
    return await prepareMembers(members, destination);
  } finally {
    materialized.cleanup();
  }
}

function publicSelection(manifest: ChartManifest): Array<[string, string]> {
  if (manifest.publicFiles.length) return [...manifest.publicFiles];
  return defaultPublicFiles(manifest.members.map((member) => member.name)).map((item) => [item.outputName, item.memberName]);
}

export async function previewKeysFromManifest(storagePath: string) {
  const manifest = await verifyExtractedChart(storagePath);
  const members = new Map(manifest.members.map((member) => [member.name, member]));
  const selected = new Map(publicSelection(manifest));
  const keyOf = (output: string | undefined) => {
    const member = output ? selected.get(output) : undefined;
    return member ? (members.get(member)?.key ?? null) : null;
  };
  const trackName = ["track.mp3", "track.ogg"].find((name) => selected.has(name)) ?? "";
  let backgroundName = ["bg.png", "bg.jpg", "bg.webp"].find((name) => selected.has(name)) ?? "";
  const videoName = VIDEO_MEMBER_NAMES.find((name) => selected.has(name)) ?? null;
  const backgroundKey = keyOf(backgroundName);
  let backgroundMime = COVER_CONTENT_TYPES[extname(backgroundName).toLowerCase()] ?? "application/octet-stream";
  if (backgroundKey) {
    const detected = await detectCover(await getObjectStore().getBytes(backgroundKey));
    backgroundName = `bg${detected.suffix}`;
    backgroundMime = detected.contentType;
  }
  return {
    maidataKey: keyOf("maidata.txt"),
    trackKey: keyOf(trackName),
    backgroundKey,
    videoKey: keyOf(videoName ?? undefined),
    trackName,
    backgroundName,
    videoName,
    backgroundMime,
  };
}

export async function extractedSourceSize(storagePath: string): Promise<number> {
  return (await loadManifest(storagePath)).members.reduce((total, member) => total + member.size, 0);
}

export function memberCompressStored(memberName: string): boolean {
  return STORED_MEDIA_SUFFIXES.has(extname(memberName).toLowerCase());
}

const PUBLIC_ORDER = ["maidata.txt", "track.mp3", "track.ogg", "bg.jpg", "bg.png", "bg.webp", ...VIDEO_MEMBER_NAMES];

async function publicMembersForDownload(manifest: ChartManifest, files: Record<string, string>): Promise<Array<[string, string]>> {
  let selected = publicSelection(manifest).filter(([, member]) => files[member]);
  const cover = selected.find(([output]) => output.startsWith("bg.") && !output.endsWith(".mp4"));
  if (cover) {
    const detected = await detectCover(readFileSync(files[cover[1]]!));
    selected = selected.map(([output, member]) => [output === cover[0] ? `bg${detected.suffix}` : output, member]);
  }
  const rank = (name: string) => {
    const index = PUBLIC_ORDER.indexOf(name);
    return index < 0 ? 99 : index;
  };
  return selected.sort((a, b) => rank(a[0]) - rank(b[0]));
}

async function writeMembersZip(target: string, members: Array<[string, string]>): Promise<void> {
  await writeZipFile(
    target,
    members.map(([name, path]) => ({ name, path, stored: memberCompressStored(name) })),
  );
}

async function writePublicZip(target: string, files: Array<[string, string]>): Promise<void> {
  const entries = [];
  for (const [name, path] of files) {
    if (name === "maidata.txt") {
      entries.push({ name, data: await formatPublicMaidata(readFileSync(path)), stored: false });
    } else {
      entries.push({ name, path, stored: true });
    }
  }
  await writeZipFile(target, entries);
}

export async function writeChartZip(target: string, storagePath: string, style: "original" | "public"): Promise<void> {
  mkdirSync(dirname(target), { recursive: true });
  if (isExtractedStorage(storagePath)) {
    const manifest = await verifyExtractedChart(storagePath);
    const materialized = await materializedMembers(manifest);
    try {
      if (style === "original") {
        await writeMembersZip(target, manifest.members.map((member) => [member.name, materialized.files[member.name]!]));
      } else {
        const selected = await publicMembersForDownload(manifest, materialized.files);
        await writePublicZip(target, selected.map(([output, member]) => [output, materialized.files[member]!]));
      }
    } finally {
      materialized.cleanup();
    }
    return;
  }
  const suffix = extname(storagePath).toLowerCase();
  const object = await materializedObject(storagePath, suffix);
  const dir = mkdtempSync(join(tmpdir(), "zppz-legacy-zip-"));
  try {
    if (style === "original" && suffix === ".zip") {
      copyFileSync(object.path, target);
    } else if (style === "original") {
      await writeMembersZip(target, Object.entries(extractAllArchiveMembers(object.path, dir)));
    } else {
      const prepared = await prepareArchive(object.path, join(dir, "assets"));
      await writePublicZip(target, PUBLIC_ORDER.filter((name) => prepared.files[name]).map((name) => [name, prepared.files[name]!]));
    }
  } finally {
    object.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function chartZipSize(storagePath: string, style: "original" | "public"): Promise<number> {
  const dir = mkdtempSync(join(tmpdir(), "zppz-chart-zip-size-"));
  try {
    const target = join(dir, "chart.zip");
    await writeChartZip(target, storagePath, style);
    return statSync(target).size;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function chartZipResponse(storagePath: string, fileName: string, style: "original" | "public"): Promise<Response> {
  const dir = mkdtempSync(join(tmpdir(), "zppz-chart-zip-"));
  const target = join(dir, "chart.zip");
  try {
    await writeChartZip(target, storagePath, style);
    return tempFileDownloadResponse(target, fileName, () => rmSync(dir, { recursive: true, force: true }));
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}
