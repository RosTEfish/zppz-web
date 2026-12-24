import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import JSZip from "jszip";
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

export type ZipEntry = { name: string; data: Buffer; stored?: boolean; unixPermissions?: number };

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

export function fileStatHeaders(path: string): Record<string, string> {
  const stat = statSync(path);
  const mtime = stat.mtimeMs / 1000;
  const etag = createHash("md5").update(`${mtime}-${stat.size}`).digest("hex");
  return {
    "accept-ranges": "bytes",
    "last-modified": new Date(stat.mtimeMs).toUTCString(),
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
    headers["set-cookie"] = `${DOWNLOAD_COOKIE_PREFIX}${downloadToken}=1; Max-Age=${DOWNLOAD_CONFIRMATION_SECONDS}; Path=/; SameSite=Lax${secure}`;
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
      headers["set-cookie"] = `${DOWNLOAD_COOKIE_PREFIX}${downloadToken}=1; Max-Age=${DOWNLOAD_CONFIRMATION_SECONDS}; Path=/; SameSite=Lax${secure}`;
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
  const parsed = parseByteRange(header, bytes.length);
  if (parsed === "malformed") {
    return new Response("Only support bytes range", { status: 400, headers: { "content-type": "text/plain; charset=utf-8" } });
  }
  if (parsed === "unsatisfiable") {
    return new Response(null, { status: 416, headers: { "content-range": `bytes */${bytes.length}` } });
  }
  if (!parsed) return new Response(bytes, { status: 200, headers: response.headers });
  const slice = bytes.subarray(parsed.start, parsed.end);
  const headers = new Headers(response.headers);
  headers.set("content-range", `bytes ${parsed.start}-${parsed.end - 1}/${bytes.length}`);
  headers.set("content-length", String(slice.length));
  return new Response(request.method === "HEAD" ? null : slice, { status: 206, headers });
}

function parseByteRange(header: string, size: number): { start: number; end: number } | "malformed" | "unsatisfiable" | null {
  const split = header.split("=", 2);
  if (split.length !== 2) return "malformed";
  if (split[0]!.trim().toLowerCase() !== "bytes") return "malformed";
  const parts = split[1]!.split(",").map((item) => item.trim()).filter(Boolean);
  if (!parts.length) return "malformed";
  if (parts.length > 1) return null;
  const part = parts[0]!;
  const match = /^(\d*)-(\d*)$/.exec(part);
  if (!match) return "malformed";
  const startText = match[1] ?? "";
  const endText = match[2] ?? "";
  if (!startText && !endText) return "malformed";
  let start: number;
  let end: number;
  if (!startText) {
    const suffix = Number(endText);
    if (!Number.isInteger(suffix) || suffix <= 0) return "malformed";
    start = Math.max(size - suffix, 0);
    end = size;
  } else {
    start = Number(startText);
    end = endText ? Number(endText) + 1 : size;
    if (!Number.isInteger(start) || !Number.isInteger(end)) return "malformed";
  }
  if (start >= size) return "unsatisfiable";
  if (start >= end) return "malformed";
  return { start, end: Math.min(end, size) };
}
