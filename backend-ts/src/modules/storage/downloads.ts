import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import JSZip from "jszip";
import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { ApiError } from "../../core/errors.ts";
import { getSettings } from "../../core/config.ts";

export const DOWNLOAD_HEADERS = {
  "Cache-Control": "private, no-store",
  "Content-Encoding": "identity",
  "X-Accel-Buffering": "no",
};
export const DOWNLOAD_TOKEN_PATTERN = /^[a-f0-9]{32}$/;
export const DOWNLOAD_COOKIE_PREFIX = "zppz_download_";
export const DOWNLOAD_CONFIRMATION_SECONDS = 300;

export function safeDownloadName(value: string, fallback: string): string {
  const cleaned = value.replace(/[\\/:*?"<>|\x00-\x1f]+/g, "_").replace(/^[ .]+|[ .]+$/g, "");
  return cleaned.slice(0, 180) || fallback;
}

export function requireDownloadToken(value: string | null | undefined): string | null {
  if (value == null || value === "") return null;
  if (!DOWNLOAD_TOKEN_PATTERN.test(value)) {
    throw new ApiError(422, [
      {
        type: "string_pattern_mismatch",
        loc: ["query", "download_token"],
        msg: "String should match pattern '^[a-f0-9]{32}$'",
        input: value,
      },
    ]);
  }
  return value;
}

export function parseCsvIds(
  value: string | null,
  options: { required: boolean; maxItems: number; emptyDetail: string; limitDetail: string },
): number[] | null {
  if (value == null || !value.trim()) {
    if (!options.required) return null;
    throw new ApiError(400, options.emptyDetail);
  }
  let result: number[];
  try {
    result = [...new Set(value.split(",").map((item) => item.trim()).filter(Boolean).map((item) => {
      const parsed = Number(item);
      if (!Number.isInteger(parsed)) throw new Error("bad");
      return parsed;
    }))];
  } catch {
    throw new ApiError(400, "ids 必须是逗号分隔的数字");
  }
  if (!result.length) throw new ApiError(400, options.emptyDetail);
  if (result.length > options.maxItems) throw new ApiError(413, options.limitDetail);
  return result;
}

export function contentDisposition(fileName: string): string {
  const asciiName = fileName.replace(/[^\x20-\x7e]/g, "").replaceAll('"', "") || "download";
  return `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

/** Starlette FileResponse Content-Disposition for a download filename. */
export function fileDownloadDisposition(fileName: string): string {
  const quoted = pythonQuote(fileName);
  if (quoted !== fileName) return `attachment; filename*=utf-8''${quoted}`;
  return `attachment; filename="${fileName}"`;
}

function pythonQuote(value: string): string {
  return Buffer.from(value, "utf8").reduce((encoded, byte) => {
    const char = String.fromCharCode(byte);
    if (/[A-Za-z0-9_.\-/]/.test(char)) return encoded + char;
    return `${encoded}%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }, "");
}

export type ZipEntry = { name: string; data: Buffer; stored?: boolean; unixPermissions?: number; externalAttr?: number };

/** Build a ZIP archive. Media defaults to stored; text can be deflated. */
export async function buildZip(entries: ZipEntry[]): Promise<Buffer> {
  const zip = new JSZip();
  // JSZip writes DOS timestamps with UTC getters. Python zipfile writes local time.
  const now = new Date();
  const stamp = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours(), now.getMinutes(), now.getSeconds()));
  for (const entry of entries) {
    const stored = entry.stored !== false;
    zip.file(entry.name, entry.data, {
      compression: stored ? "STORE" : "DEFLATE",
      binary: true,
      createFolders: false,
      date: stamp,
      unixPermissions: entry.unixPermissions ?? 0o100644,
    });
  }
  return Buffer.from(await zip.generateAsync({ type: "uint8array", compression: "DEFLATE", platform: "UNIX" }));
}

/** Outer batch archives follow zipstream: data descriptors, UTF-8 names, no Unicode path extra field. */
export async function buildStreamingZip(entries: ZipEntry[]): Promise<Buffer> {
  const writer = new ZipWriter(new Uint8ArrayWriter(), {
    dataDescriptor: true,
    extendedTimestamp: false,
    versionMadeBy: 0x0314,
  });
  const stamp = new Date();
  for (const entry of entries) {
    const stored = entry.stored !== false;
    await writer.add(entry.name, new Uint8ArrayReader(entry.data), {
      level: stored ? 0 : undefined,
      dataDescriptor: true,
      extendedTimestamp: false,
      ...(entry.externalAttr != null ? { externalFileAttributes: entry.externalAttr } : { unixMode: entry.unixPermissions ?? 0o100644 }),
      version: 20,
      versionMadeBy: 0x0314,
      lastModDate: stamp,
    });
  }
  return Buffer.from(await writer.close());
}

function pythonMtimeSeconds(mtimeNs: bigint): number {
  return Number(mtimeNs / 1_000_000_000n) + Number(mtimeNs % 1_000_000_000n) * 1e-9;
}

function pythonFloatStr(value: number): string {
  const text = String(value);
  return /[.eE]/.test(text) ? text : `${text}.0`;
}

export function fileStatHeaders(path: string): Record<string, string> {
  const stat = statSync(path, { bigint: true });
  const mtime = pythonMtimeSeconds(stat.mtimeNs);
  const etag = createHash("md5").update(`${pythonFloatStr(mtime)}-${stat.size}`).digest("hex");
  return {
    "accept-ranges": "bytes",
    "last-modified": new Date(Number(stat.mtimeMs)).toUTCString(),
    etag: `"${etag}"`,
    "content-length": String(stat.size),
  };
}

export function zipResponse(bytes: Buffer, fileName: string, downloadToken?: string | null, disposition: "stream" | "file" = "stream"): Response {
  if (disposition === "file") return generatedFileResponse(bytes, fileName, downloadToken);
  const headers: Record<string, string> = {
    ...DOWNLOAD_HEADERS,
    "content-type": "application/zip",
    "Content-Disposition": contentDisposition(fileName),
    "Content-Length": String(bytes.length),
  };
  if (downloadToken && DOWNLOAD_TOKEN_PATTERN.test(downloadToken)) {
    const secure = getSettings().secureCookies ? "; Secure" : "";
    headers["set-cookie"] = `${DOWNLOAD_COOKIE_PREFIX}${downloadToken}=1; Max-Age=${DOWNLOAD_CONFIRMATION_SECONDS}; Path=/; SameSite=lax${secure}`;
  }
  return new Response(bytes, { headers });
}

function generatedFileResponse(bytes: Buffer, fileName: string, downloadToken?: string | null): Response {
  const dir = mkdtempSync(join(tmpdir(), "zppz-chart-zip-"));
  const path = join(dir, "chart.zip");
  try {
    writeFileSync(path, bytes);
    const headers: Record<string, string> = {
      ...DOWNLOAD_HEADERS,
      ...fileStatHeaders(path),
      "content-type": "application/zip",
      "Content-Disposition": fileDownloadDisposition(fileName),
    };
    if (downloadToken && DOWNLOAD_TOKEN_PATTERN.test(downloadToken)) {
      const secure = getSettings().secureCookies ? "; Secure" : "";
      headers["set-cookie"] = `${DOWNLOAD_COOKIE_PREFIX}${downloadToken}=1; Max-Age=${DOWNLOAD_CONFIRMATION_SECONDS}; Path=/; SameSite=lax${secure}`;
    }
    return new Response(bytes, { headers });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function fileDownloadResponse(path: string, fileName: string): Response {
  const bytes = readFileSync(path);
  return new Response(bytes, {
    headers: {
      ...DOWNLOAD_HEADERS,
      ...fileStatHeaders(path),
      "content-type": "application/octet-stream",
      "Content-Disposition": fileDownloadDisposition(fileName),
    },
  });
}

export async function rangedFileResponse(request: Request, response: Response): Promise<Response | null> {
  if (response.status !== 200 || response.headers.get("accept-ranges") !== "bytes") return null;
  const header = request.headers.get("range");
  if (!header || (request.method !== "GET" && request.method !== "HEAD")) return null;
  const ifRange = request.headers.get("if-range");
  if (ifRange && ifRange !== response.headers.get("etag") && ifRange !== response.headers.get("last-modified")) return null;
  const bytes = Buffer.from(await response.arrayBuffer());
  const parsed = parseByteRanges(header, bytes.length);
  if (parsed === "unsatisfiable") {
    return new Response(null, { status: 416, headers: { "content-range": `bytes */${bytes.length}`, "content-type": "text/plain; charset=utf-8" } });
  }
  if (typeof parsed === "string") {
    return new Response(parsed, { status: 400, headers: { "content-type": "text/plain; charset=utf-8" } });
  }
  if (!parsed.length) return new Response(bytes, { status: 200, headers: response.headers });
  if (parsed.length === 1) {
    const range = parsed[0]!;
    const slice = bytes.subarray(range.start, range.end);
    const headers = new Headers(response.headers);
    headers.set("content-range", `bytes ${range.start}-${range.end - 1}/${bytes.length}`);
    headers.set("content-length", String(slice.length));
    return new Response(slice, { status: 206, headers });
  }
  const boundary = randomBytes(13).toString("hex");
  const contentType = response.headers.get("content-type") ?? "application/octet-stream";
  const parts: Buffer[] = [];
  for (const range of parsed) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Type: ${contentType}\r\nContent-Range: bytes ${range.start}-${range.end - 1}/${bytes.length}\r\n\r\n`,
        "latin1",
      ),
    );
    parts.push(bytes.subarray(range.start, range.end));
    parts.push(Buffer.from("\r\n"));
  }
  parts.push(Buffer.from(`--${boundary}--`, "latin1"));
  const body = Buffer.concat(parts);
  const headers = new Headers(response.headers);
  headers.set("content-type", `multipart/byteranges; boundary=${boundary}`);
  headers.set("content-length", String(body.length));
  return new Response(body, { status: 206, headers });
}

function parseByteRanges(header: string, size: number): Array<{ start: number; end: number }> | string | "unsatisfiable" {
  const splitAt = header.indexOf("=");
  if (splitAt < 0) return "Malformed range header.";
  const units = header.slice(0, splitAt).trim().toLowerCase();
  const rangeText = header.slice(splitAt + 1);
  if (units !== "bytes") return "Only support bytes range";
  if (rangeText.split(",").length > 100) return [];
  const ranges: Array<{ start: number; end: number }> = [];
  for (const raw of rangeText.split(",")) {
    const part = raw.trim();
    if (!part || part === "-" || !part.includes("-")) continue;
    const dash = part.indexOf("-");
    const startText = part.slice(0, dash).trim();
    const endText = part.slice(dash + 1).trim();
    try {
      const start = startText ? Number.parseInt(startText, 10) : Math.max(size - Number.parseInt(endText, 10), 0);
      const end = startText && endText && Number.parseInt(endText, 10) < size ? Number.parseInt(endText, 10) + 1 : size;
      if (!Number.isInteger(start) || !Number.isInteger(end) || (startText && Number.isNaN(Number(startText))) || (endText && Number.isNaN(Number(endText)))) continue;
      if ((startText && !/^[+-]?\d+$/.test(startText)) || (endText && !/^[+-]?\d+$/.test(endText))) continue;
      ranges.push({ start, end });
    } catch {
      continue;
    }
  }
  if (!ranges.length) return "Range header: range must be requested";
  if (ranges.some((range) => !(range.start >= 0 && range.start < size))) return "unsatisfiable";
  if (ranges.some((range) => range.start >= range.end)) return "Range header: start must be less than end";
  if (ranges.length === 1) return ranges;
  ranges.sort((left, right) => left.start - right.start || left.end - right.end);
  const merged = [ranges[0]!];
  for (const range of ranges.slice(1)) {
    const last = merged[merged.length - 1]!;
    if (range.start <= last.end) last.end = Math.max(last.end, range.end);
    else merged.push(range);
  }
  return merged;
}
