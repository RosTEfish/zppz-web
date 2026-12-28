import { createHash, randomBytes } from "node:crypto";
import { createWriteStream, statSync } from "node:fs";
import { Writable } from "node:stream";
import JSZip from "jszip";
import {
  BlobReader,
  configure,
  Uint8ArrayReader,
  ZipFS,
  ZipWriter,
  type ZipDirectoryEntryExportOptions,
} from "@zip.js/zip.js";
import { ApiError } from "../../core/errors.ts";

export const DOWNLOAD_HEADERS = {
  "Cache-Control": "private, no-store",
  "Content-Encoding": "identity",
  "X-Accel-Buffering": "no",
};
export const DOWNLOAD_TOKEN_PATTERN = /^[a-f0-9]{32}$/;
export const DOWNLOAD_COOKIE_PREFIX = "zppz_download_";
export const DOWNLOAD_CONFIRMATION_SECONDS = 300;
export const MAX_BATCH_FILES = 500;
export const MAX_BATCH_SOURCE_BYTES = 10 * 1024 * 1024 * 1024;

configure({ useWebWorkers: false });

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

export type FileZipEntry = { name: string; stored?: boolean; unixPermissions?: number } & ({ path: string; data?: undefined } | { data: Uint8Array; path?: undefined });

/** Write a ZIP archive to disk, streaming each member from its source file. */
export async function writeZipFile(target: string, entries: FileZipEntry[]): Promise<void> {
  const output = createWriteStream(target);
  const writer = new ZipWriter(
    Writable.toWeb(output) as WritableStream<Uint8Array>,
    { dataDescriptor: true, extendedTimestamp: false, versionMadeBy: 0x0314, lastModDate: new Date() },
  );
  try {
    for (const entry of entries) {
      const reader = entry.path != null ? new BlobReader(Bun.file(entry.path)) : new Uint8ArrayReader(entry.data!);
      await writer.add(entry.name, reader, {
        level: entry.stored === false ? 6 : 0,
        externalFileAttributes: ((entry.unixPermissions ?? 0o100644) << 16) >>> 0,
      });
    }
    await writer.close();
  } catch (error) {
    output.destroy();
    throw error;
  }
}

export type BatchZipEntry = { name: string; path: string };

export type PreparedZip = { fileName: string; fileSize: number; response(): Response; cleanup(): void };

function once(fn: () => void): () => void {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    fn();
  };
}

function streamWithCleanup(source: ReadableStream<Uint8Array>, cleanup: () => void): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  const finish = once(cleanup);
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            finish();
            controller.close();
          } else {
            controller.enqueue(value);
          }
        } catch (error) {
          finish();
          controller.error(error);
        }
      },
      async cancel(reason) {
        try {
          await reader.cancel(reason);
        } finally {
          finish();
        }
      },
    },
    { highWaterMark: 0 },
  );
}

/** Outer batch archive: stored members streamed from disk. The size is known up front for metadata responses. */
export async function prepareStreamingZip(entries: BatchZipEntry[], fileName: string, report: string, cleanup: () => void): Promise<PreparedZip> {
  const zip = new ZipFS();
  for (const entry of entries) {
    zip.addBlob(entry.name, Bun.file(entry.path), { unixMode: 0o100644 });
  }
  if (report) zip.addUint8Array("_下载报告.txt", Buffer.from(report), { externalFileAttributes: 25165824 });
  const options: ZipDirectoryEntryExportOptions = {
    level: 0,
    bufferedWrite: false,
    dataDescriptor: true,
    extendedTimestamp: false,
    versionMadeBy: 0x0314,
    lastModDate: new Date(),
  };
  const fileSize = await zip.getExportedSize(options);
  return {
    fileName,
    fileSize,
    cleanup,
    response() {
      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
      zip.exportWritable(writable, options).catch((error) => writable.abort(error).catch(() => undefined));
      return new Response(streamWithCleanup(readable, cleanup), {
        headers: {
          ...DOWNLOAD_HEADERS,
          "content-type": "application/zip",
          "Content-Disposition": contentDisposition(fileName),
          "Content-Length": String(fileSize),
        },
      });
    },
  };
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

const TEMP_FILE_RETENTION_MS = 60_000;

/**
 * Serve a temporary ZIP as a native file body: Bun drops Content-Length for JavaScript streams.
 * The response keeps its own descriptor, so removing the file while it is being sent is safe.
 */
export function tempFileDownloadResponse(path: string, fileName: string, cleanup: () => void): Response {
  setTimeout(cleanup, TEMP_FILE_RETENTION_MS).unref();
  return new Response(Bun.file(path), {
    headers: {
      ...DOWNLOAD_HEADERS,
      ...fileStatHeaders(path),
      "content-type": "application/zip",
      "Content-Disposition": fileDownloadDisposition(fileName),
    },
  });
}

export function fileDownloadResponse(path: string, fileName: string): Response {
  return new Response(Bun.file(path), {
    headers: {
      ...DOWNLOAD_HEADERS,
      ...fileStatHeaders(path),
      "content-type": "application/octet-stream",
      "Content-Disposition": fileDownloadDisposition(fileName),
    },
  });
}

export function redirectDownload(url: string): Response {
  return new Response(null, { status: 307, headers: { location: url, "cache-control": "private, no-store" } });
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
