import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { MP3 } from "jamp3";
import { parseBuffer } from "music-metadata";
import sharp from "sharp";
import { extractListedMembers, listArchiveMembers, MISSING_SEVENZIP_ERROR, type ListedMember } from "./sevenzip.ts";

export const SUPPORTED_ARCHIVE_SUFFIXES = new Set([".zip", ".7z", ".rar"]);
const COVER_SUFFIXES = new Set([".png", ".jpg", ".webp"]);
const AUDIO_SUFFIXES = new Set([".mp3", ".ogg"]);
export const VIDEO_MEMBER_NAMES = ["bg.mp4", "mv.mp4", "pv.mp4"];
const MAX_ARCHIVE_ENTRIES = 2048;
const MAX_MAIDATA_BYTES = 1024 * 1024;
const MAX_COVER_BYTES = 20 * 1024 * 1024;
const MAX_MEMBER_BYTES = 512 * 1024 * 1024;
const MAX_TOTAL_UNCOMPRESSED_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_COMPRESSION_RATIO = 200;
/** Pillow's decompression-bomb warning threshold. */
export const MAX_IMAGE_PIXELS = 89_478_485;
export const COVER_CONTENT_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp" };

export class ArchiveParseError extends Error {}

export type ParsedLevel = { slot: string; level: string; designer: string };
export type PublicArchiveMember = { outputName: string; memberName: string };
export type ParsedArchive = {
  title: string;
  author: string;
  levels: ParsedLevel[];
  coverBytes: Buffer | null;
  coverSuffix: string;
  trackDurationSeconds: number;
  archivePath: string | null;
  publicFiles: PublicArchiveMember[];
  hasReadme: boolean;
  warnings?: Array<{ issueType: string; message: string }>;
};
export type PreparedArchive = { parsed: ParsedArchive; files: Record<string, string>; members: Record<string, string> };

function posixName(name: string): string {
  return name.replaceAll("\\", "/");
}

function validateMemberName(name: string): string {
  const normalized = posixName(name);
  if (!normalized || normalized.includes("\0") || normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
    throw new ArchiveParseError("压缩包包含绝对路径");
  }
  if (normalized.split("/").some((part) => part === "" || part === "." || part === "..")) {
    throw new ArchiveParseError("压缩包包含不安全路径");
  }
  return normalized;
}

function memberSortKey(name: string): [number, string] {
  const normalized = posixName(name);
  return [normalized.split("/").length, normalized.toLowerCase()];
}

function selectMembers(names: string[]): [string, string, string] {
  if (names.length > MAX_ARCHIVE_ENTRIES) throw new ArchiveParseError(`压缩包文件数量不能超过 ${MAX_ARCHIVE_ENTRIES}`);
  const normalized = names.map(validateMemberName);
  const maidata = normalized.filter((name) => basename(name).toLowerCase() === "maidata.txt");
  if (!maidata.length) throw new ArchiveParseError("压缩包缺少 maidata.txt");
  const maidataName = [...maidata].sort((a, b) => memberSortKey(a)[0] - memberSortKey(b)[0] || memberSortKey(a)[1].localeCompare(memberSortKey(b)[1]))[0]!;
  const covers: string[] = [];
  const tracks: string[] = [];
  for (const name of normalized) {
    const base = basename(name);
    const stem = base.replace(/\.[^.]+$/, "").toLowerCase();
    const suffix = extname(base).toLowerCase();
    if (stem === "bg" && COVER_SUFFIXES.has(suffix)) covers.push(name);
    if (stem === "track" && AUDIO_SUFFIXES.has(suffix)) tracks.push(name);
  }
  if (!covers.length) throw new ArchiveParseError("压缩包缺少 bg.jpg、bg.png 或 bg.webp");
  if (!tracks.length) throw new ArchiveParseError("压缩包缺少 track.mp3 或 track.ogg");
  const pick = (items: string[]) =>
    [...items].sort((a, b) => memberSortKey(a)[0] - memberSortKey(b)[0] || memberSortKey(a)[1].localeCompare(memberSortKey(b)[1]))[0]!;
  return [maidataName, pick(tracks), pick(covers)];
}

function selectVideo(names: string[]): string | null {
  const priorities = Object.fromEntries(VIDEO_MEMBER_NAMES.map((name, index) => [name, index]));
  const candidates = names.filter((name) => basename(name).toLowerCase() in priorities);
  if (!candidates.length) return null;
  return [...candidates].sort((a, b) => {
    const pa = priorities[basename(a).toLowerCase()] ?? 99;
    const pb = priorities[basename(b).toLowerCase()] ?? 99;
    return pa - pb || memberSortKey(a)[0] - memberSortKey(b)[0] || memberSortKey(a)[1].localeCompare(memberSortKey(b)[1]);
  })[0]!;
}

function sevenzipError(exc: unknown, suffix: string): ArchiveParseError {
  const message = exc instanceof Error ? exc.message.trim() : String(exc);
  if (
    ["不支持加密压缩包", "archive cannot contain symbolic links", "压缩包包含不安全路径", MISSING_SEVENZIP_ERROR].includes(message) ||
    message.startsWith("谱面校验超时") ||
    message.endsWith("大小超出限制") ||
    message.startsWith("无法启动 7z")
  ) {
    return new ArchiveParseError(message);
  }
  const label = suffix.replace(/^\./, "").toUpperCase() || "压缩包";
  if (suffix === ".zip" && !message.includes("损坏")) return new ArchiveParseError(`ZIP 压缩包解析失败: ${message}`);
  return new ArchiveParseError(`${label} 压缩包解析失败: ${message}`);
}

function listSafeArchiveMembers(path: string): ListedMember[] {
  const suffix = extname(path).toLowerCase();
  if (!SUPPORTED_ARCHIVE_SUFFIXES.has(suffix)) throw new ArchiveParseError("仅支持 zip、7z、rar 压缩包");
  let listed: ListedMember[];
  try {
    listed = listArchiveMembers(path);
  } catch (error) {
    throw sevenzipError(error, suffix);
  }
  if (listed.filter((item) => !item.isDirectory).length > MAX_ARCHIVE_ENTRIES) throw new ArchiveParseError(`压缩包文件数量不能超过 ${MAX_ARCHIVE_ENTRIES}`);
  const members: ListedMember[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (const item of listed) {
    if (item.isDirectory) continue;
    if (item.symlink) throw new ArchiveParseError("archive cannot contain symbolic links");
    if (item.encrypted) throw new ArchiveParseError("不支持加密压缩包");
    const name = validateMemberName(item.listedName);
    if (seen.has(name)) throw new ArchiveParseError("压缩包包含重复文件名");
    seen.add(name);
    const packed = suffix === ".7z" && item.compressed <= 0 ? item.uncompressed || 1 : item.compressed;
    if (item.uncompressed < 0 || item.uncompressed > MAX_MEMBER_BYTES) throw new ArchiveParseError(`${basename(name)} 大小超出限制`);
    total += item.uncompressed;
    if (total > MAX_TOTAL_UNCOMPRESSED_BYTES) throw new ArchiveParseError("压缩包解压后总大小超出限制");
    if (item.uncompressed && (packed <= 0 || item.uncompressed / packed > MAX_COMPRESSION_RATIO)) {
      throw new ArchiveParseError(`${basename(name)} 压缩倍率过高`);
    }
    members.push({ ...item, name });
  }
  if (suffix === ".7z" && total && total / Math.max(statSync(path).size, 1) > MAX_COMPRESSION_RATIO) {
    throw new ArchiveParseError("7z 压缩包总压缩倍率过高");
  }
  return members;
}

export function extractAllArchiveMembers(path: string, destination: string): Record<string, string> {
  const suffix = extname(path).toLowerCase();
  if (!SUPPORTED_ARCHIVE_SUFFIXES.has(suffix)) throw new ArchiveParseError("仅支持 zip、7z、rar 压缩包");
  const members = listSafeArchiveMembers(path);
  if (!members.length) throw new ArchiveParseError("压缩包缺少 maidata.txt");
  try {
    return extractListedMembers(path, members, destination, MAX_MEMBER_BYTES);
  } catch (error) {
    throw sevenzipError(error, suffix);
  }
}

export function decodeMaidata(raw: Buffer): string {
  for (const encoding of ["utf-8", "shift_jis", "gbk"] as const) {
    try {
      const text = new TextDecoder(encoding, { fatal: true }).decode(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf ? raw.subarray(3) : raw);
      return text;
    } catch {
      // try next
    }
  }
  throw new ArchiveParseError("maidata.txt 编码无法识别");
}

function fieldValue(line: string): string {
  return line.slice(line.indexOf("=") + 1).trim();
}

export function isReadmeMember(name: string): boolean {
  const base = basename(posixName(name)).toLowerCase();
  return base === "readme" || base.startsWith("readme.");
}

export function archiveHasReadme(path: string): boolean {
  if (!SUPPORTED_ARCHIVE_SUFFIXES.has(extname(path).toLowerCase())) return false;
  return listSafeArchiveMembers(path).some((member) => isReadmeMember(member.listedName));
}

export function parseMaidata(text: string): { title: string; author: string; levels: ParsedLevel[] } {
  let title = "";
  let author = "";
  let globalDesigner = "";
  const slotDesigners: Record<string, string> = {};
  const seen = new Set<string>();
  const playable = new Set(
    [...text.matchAll(/^&inote_([1-7])=(.*?)(?=^&[A-Za-z0-9_]+=|$(?![\s\S]))/gims)].filter((match) => match[2]?.trim()).map((match) => match[1]!),
  );
  const levels: ParsedLevel[] = [];
  for (const line of text.split(/\r?\n/)) {
    const stripped = line.trim();
    const lowered = stripped.toLowerCase();
    if (lowered.startsWith("&title=")) {
      title = fieldValue(stripped);
      continue;
    }
    if (lowered.startsWith("&artist=")) {
      author = fieldValue(stripped);
      continue;
    }
    if (lowered.startsWith("&des=")) {
      globalDesigner = fieldValue(stripped);
      continue;
    }
    const designer = stripped.match(/^&des([1-7])=(.*)$/i);
    if (designer) {
      slotDesigners[designer[1]!] = designer[2]!.trim();
      continue;
    }
    const match = stripped.match(/^&lv_([1-7])=(.+)$/i);
    if (!match || seen.has(match[1]!) || !playable.has(match[1]!)) continue;
    const level = match[2]!.replace(/[\[\]【】()（）]/g, "").trim();
    if (!level) continue;
    seen.add(match[1]!);
    levels.push({ slot: match[1]!, level, designer: "" });
  }
  if (!title) throw new ArchiveParseError("maidata.txt 缺少 &title= 字段");
  if (!author) throw new ArchiveParseError("maidata.txt 缺少 &artist= 字段");
  if (!levels.length) throw new ArchiveParseError("maidata.txt 未找到同时包含难度和谱面内容的可生成条目");
  for (const level of levels) level.designer = slotDesigners[level.slot] || globalDesigner;
  return { title, author, levels };
}

async function mp3AcceptedByMutagenRules(path: string): Promise<boolean> {
  const data = await new MP3().read(path, { mpeg: true, mpegQuick: false, id3v2: true, id3v1: true });
  const frames = data.mpeg?.frameCount ?? 0;
  const tagged = (data.frames?.headers.length ?? 0) > 0;
  return tagged || frames >= 2;
}

async function audioDuration(path: string, name: string): Promise<number> {
  const label = basename(name);
  const ogg = extname(name).toLowerCase() === ".ogg";
  try {
    if (!ogg && !(await mp3AcceptedByMutagenRules(path))) {
      throw new ArchiveParseError(`${label} 音频损坏或无法解析`);
    }
    const metadata = await parseBuffer(readFileSync(path), { mimeType: ogg ? "audio/ogg" : "audio/mpeg" });
    const duration = Number(metadata.format.duration ?? 0);
    if (duration > 0) return duration;
    if (ogg && !metadata.format.codec) throw new ArchiveParseError(`${label} 音频损坏或时长为 0`);
    if (!ogg && metadata.format.codec) throw new ArchiveParseError(`${label} 音频损坏或时长为 0`);
    throw new ArchiveParseError(`${label} 音频损坏或无法解析`);
  } catch (error) {
    if (error instanceof ArchiveParseError) throw error;
    throw new ArchiveParseError(`${label} 音频损坏或无法解析`);
  }
}

export async function detectCover(raw: Buffer): Promise<{ suffix: string; contentType: string }> {
  let format: string | undefined;
  try {
    const meta = await sharp(raw, { failOn: "error", limitInputPixels: MAX_IMAGE_PIXELS }).metadata();
    format = meta.format;
  } catch {
    throw new ArchiveParseError("封面图片损坏、过大或无法识别");
  }
  if (format === "png") return { suffix: ".png", contentType: "image/png" };
  if (format === "jpeg") return { suffix: ".jpg", contentType: "image/jpeg" };
  if (format === "webp") return { suffix: ".webp", contentType: "image/webp" };
  throw new ArchiveParseError("封面图片格式不受支持，仅支持 PNG、JPEG 或 WebP");
}

export function defaultPublicFiles(names: string[]): PublicArchiveMember[] {
  const [maidata, track, cover] = selectMembers(names);
  const video = selectVideo(names);
  const files = [
    { outputName: "maidata.txt", memberName: maidata },
    { outputName: `track${extname(track).toLowerCase()}`, memberName: track },
    { outputName: `bg${extname(cover).toLowerCase()}`, memberName: cover },
  ];
  if (video) files.push({ outputName: basename(video).toLowerCase(), memberName: video });
  return files;
}

export async function prepareMembers(members: Record<string, string>, destination: string, archivePath: string | null = null): Promise<PreparedArchive> {
  mkdirSync(destination, { recursive: true });
  const names = Object.keys(members);
  const [maidata, track, cover] = selectMembers(names);
  const video = selectVideo(names);
  if (statSync(members[maidata]!).size > MAX_MAIDATA_BYTES) throw new ArchiveParseError("maidata.txt 大小超出限制");
  if (statSync(members[cover]!).size > MAX_COVER_BYTES) throw new ArchiveParseError("封面图片大小超出限制");
  const files: Record<string, string> = {};
  const copySelected = (kind: string, memberName: string) => {
    const output = kind === "video" ? basename(memberName).toLowerCase() : kind === "maidata" ? "maidata.txt" : `${kind}${extname(memberName).toLowerCase()}`;
    const target = join(destination, output);
    copyFileSync(members[memberName]!, target);
    files[output] = target;
  };
  copySelected("maidata", maidata);
  copySelected("track", track);
  copySelected("bg", cover);
  if (video) copySelected("video", video);
  const maidataRaw = readFileSync(files["maidata.txt"]!);
  const coverName = Object.keys(files).find((name) => name.startsWith("bg.") && !name.endsWith(".mp4"))!;
  const coverBytes = readFileSync(files[coverName]!);
  const detected = await detectCover(coverBytes);
  const normalizedCover = `bg${detected.suffix}`;
  const warnings: Array<{ issueType: string; message: string }> = [];
  if (normalizedCover !== coverName) {
    const next = join(destination, normalizedCover);
    copyFileSync(files[coverName]!, next);
    delete files[coverName];
    files[normalizedCover] = next;
    warnings.push({
      issueType: "cover_format_normalized",
      message: `封面实际格式为 ${detected.suffix.slice(1).toUpperCase()}，已从 ${coverName} 自动规范为 ${normalizedCover}`,
    });
  }
  const parsedMaidata = parseMaidata(decodeMaidata(maidataRaw));
  const trackName = files["track.mp3"] ? "track.mp3" : "track.ogg";
  const duration = await audioDuration(files[trackName]!, trackName);
  const publicFiles = [
    { outputName: "maidata.txt", memberName: maidata },
    { outputName: trackName, memberName: track },
    { outputName: normalizedCover, memberName: cover },
  ];
  if (video) publicFiles.push({ outputName: basename(video).toLowerCase(), memberName: video });
  return {
    parsed: {
      title: parsedMaidata.title,
      author: parsedMaidata.author,
      levels: parsedMaidata.levels,
      coverBytes,
      coverSuffix: detected.suffix,
      trackDurationSeconds: duration,
      archivePath,
      publicFiles,
      hasReadme: names.some(isReadmeMember),
      warnings,
    },
    files,
    members,
  };
}

export async function prepareArchive(path: string, destination: string): Promise<PreparedArchive> {
  const suffix = extname(path).toLowerCase();
  if (!SUPPORTED_ARCHIVE_SUFFIXES.has(suffix)) throw new ArchiveParseError("仅支持 zip、7z、rar 压缩包");
  mkdirSync(destination, { recursive: true });
  try {
    const members = extractAllArchiveMembers(path, join(destination, "members"));
    return await prepareMembers(members, destination, path);
  } catch (error) {
    if (error instanceof ArchiveParseError) throw error;
    throw new ArchiveParseError(`${suffix.replace(/^\./, "").toUpperCase()} 压缩包解析失败: ${error instanceof Error ? error.message : error}`);
  }
}

export async function formatPublicMaidata(raw: Buffer): Promise<Buffer> {
  try {
    const mod = await import("../simai/index.ts");
    if (typeof mod.formatMaidataBytes === "function") return Buffer.from(mod.formatMaidataBytes(raw));
  } catch {
    // Fall back to the original bytes if normalization is unavailable.
  }
  return raw;
}

export function withTempDir<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
