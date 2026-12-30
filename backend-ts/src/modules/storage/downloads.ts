import { createWriteStream, statSync } from "node:fs";
import { Writable } from "node:stream";
import {
  BlobReader,
  configure,
  Uint8ArrayReader,
  ZipFS,
  ZipWriter,
  type ZipDirectoryEntryExportOptions,
} from "@zip.js/zip.js";
import { ApiError } from "../../core/errors.ts";
import { DOWNLOAD_CONFIRMATION_SECONDS, DOWNLOAD_COOKIE_PREFIX } from "../../../../shared/contracts.ts";

export const DOWNLOAD_HEADERS = {
  "Cache-Control": "private, no-store",
  "Content-Encoding": "identity",
  "X-Accel-Buffering": "no",
};
export const DOWNLOAD_TOKEN_PATTERN = /^[a-f0-9]{32}$/;
export { DOWNLOAD_COOKIE_PREFIX, DOWNLOAD_CONFIRMATION_SECONDS };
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
    throw new ApiError(422, [{ msg: "String should match pattern '^[a-f0-9]{32}$'" }]);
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

/** RFC 5987/6266 attachment header for a download filename. */
export function contentDisposition(fileName: string): string {
  const asciiName = fileName.replace(/[^\x20-\x7e]/g, "").replaceAll('"', "") || "download";
  return `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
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
  if (report) zip.addUint8Array("_下载报告.txt", Buffer.from(report));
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

export function fileStatHeaders(path: string): Record<string, string> {
  const stat = statSync(path, { bigint: true });
  const etag = `${stat.mtimeNs.toString(16)}-${stat.size.toString(16)}`;
  return {
    "accept-ranges": "bytes",
    "last-modified": new Date(Number(stat.mtimeMs)).toUTCString(),
    etag: `"${etag}"`,
    "content-length": String(stat.size),
  };
}

/**
 * Serve a temporary ZIP with a native file body so Bun keeps Content-Length.
 * The opened descriptor stays valid after the temporary directory is removed.
 */
export function tempFileDownloadResponse(path: string, fileName: string, cleanup: () => void): Response {
  const headers = {
    ...DOWNLOAD_HEADERS,
    ...fileStatHeaders(path),
    "content-type": "application/zip",
    "Content-Disposition": contentDisposition(fileName),
  };
  const response = new Response(Bun.file(path), { headers });
  setTimeout(cleanup, 0).unref();
  return response;
}

export function fileDownloadResponse(path: string, fileName: string): Response {
  return new Response(Bun.file(path), {
    headers: {
      ...DOWNLOAD_HEADERS,
      ...fileStatHeaders(path),
      "content-type": "application/octet-stream",
      "Content-Disposition": contentDisposition(fileName),
    },
  });
}

export function redirectDownload(url: string): Response {
  return new Response(null, { status: 307, headers: { location: url, "cache-control": "private, no-store" } });
}

type ByteRange = { start: number; end: number };

function parseSingleByteRange(header: string, size: number): ByteRange | "malformed" | "unsatisfiable" | "multiple" {
  const splitAt = header.indexOf("=");
  if (splitAt < 0) return "malformed";
  if (header.slice(0, splitAt).trim().toLowerCase() !== "bytes") return "malformed";
  const rangeText = header.slice(splitAt + 1);
  if (rangeText.includes(",")) return "multiple";
  const part = rangeText.trim();
  if (!part || !part.includes("-")) return "malformed";
  const dash = part.indexOf("-");
  const startText = part.slice(0, dash).trim();
  const endText = part.slice(dash + 1).trim();
  if ((startText && !/^\d+$/.test(startText)) || (endText && !/^\d+$/.test(endText))) return "malformed";
  if (!startText && !endText) return "malformed";
  if (!startText) {
    const suffix = Number(endText);
    if (!suffix) return "unsatisfiable";
    return { start: Math.max(size - suffix, 0), end: size };
  }
  const start = Number(startText);
  const end = endText ? Math.min(Number(endText) + 1, size) : size;
  if (start >= size) return "unsatisfiable";
  if (start >= end) return "malformed";
  return { start, end };
}

function sliceStream(body: ReadableStream<Uint8Array>, start: number, end: number): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let position = 0;
  let remaining = end - start;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (remaining > 0) {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            return;
          }
          if (!value?.byteLength) continue;
          const chunkStart = position;
          position += value.byteLength;
          if (position <= start) continue;
          const offset = Math.max(0, start - chunkStart);
          const take = Math.min(value.byteLength - offset, remaining);
          controller.enqueue(value.subarray(offset, offset + take));
          remaining -= take;
          if (remaining === 0) {
            await reader.cancel().catch(() => undefined);
            controller.close();
            return;
          }
        }
        await reader.cancel().catch(() => undefined);
        controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

/** Handle a single-range request without buffering the whole file. Multiple ranges fall back to the full 200 response. */
export async function rangedFileResponse(request: Request, response: Response): Promise<Response | null> {
  if (response.status !== 200 || response.headers.get("accept-ranges") !== "bytes") return null;
  const header = request.headers.get("range");
  if (!header || (request.method !== "GET" && request.method !== "HEAD")) return null;
  const ifRange = request.headers.get("if-range");
  if (ifRange && ifRange !== response.headers.get("etag") && ifRange !== response.headers.get("last-modified")) return null;
  const size = Number(response.headers.get("content-length"));
  if (!Number.isFinite(size) || size < 0) return null;
  const parsed = parseSingleByteRange(header, size);
  if (parsed === "multiple") return null;
  if (parsed === "malformed") {
    await response.body?.cancel().catch(() => undefined);
    return new Response("Malformed range header.", { status: 400, headers: { "content-type": "text/plain; charset=utf-8" } });
  }
  if (parsed === "unsatisfiable") {
    await response.body?.cancel().catch(() => undefined);
    return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}`, "content-type": "text/plain; charset=utf-8" } });
  }
  const headers = new Headers(response.headers);
  headers.set("content-range", `bytes ${parsed.start}-${parsed.end - 1}/${size}`);
  headers.set("content-length", String(parsed.end - parsed.start));
  if (request.method === "HEAD" || !response.body || parsed.end === parsed.start) {
    await response.body?.cancel().catch(() => undefined);
    return new Response(null, { status: 206, headers });
  }
  return new Response(sliceStream(response.body, parsed.start, parsed.end), { status: 206, headers });
}
