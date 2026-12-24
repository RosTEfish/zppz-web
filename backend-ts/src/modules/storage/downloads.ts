import { readFileSync, statSync } from "node:fs";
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

export type ZipEntry = { name: string; data: Buffer; stored?: boolean };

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
      unixPermissions: 0o100644,
    });
  }
  return Buffer.from(await zip.generateAsync({ type: "uint8array", compression: "DEFLATE", platform: "UNIX" }));
}

export function zipResponse(bytes: Buffer, fileName: string, downloadToken?: string | null, disposition: "stream" | "file" = "stream"): Response {
  const headers: Record<string, string> = {
    ...DOWNLOAD_HEADERS,
    "content-type": "application/zip",
    "Content-Disposition": disposition === "file" ? fileDownloadDisposition(fileName) : contentDisposition(fileName),
    "Content-Length": String(bytes.length),
  };
  if (downloadToken && DOWNLOAD_TOKEN_PATTERN.test(downloadToken)) {
    const secure = getSettings().secureCookies ? "; Secure" : "";
    headers["set-cookie"] = `${DOWNLOAD_COOKIE_PREFIX}${downloadToken}=1; Max-Age=${DOWNLOAD_CONFIRMATION_SECONDS}; Path=/; SameSite=Lax${secure}`;
  }
  return new Response(bytes, { headers });
}

export function fileDownloadResponse(path: string, fileName: string): Response {
  const bytes = readFileSync(path);
  return new Response(bytes, {
    headers: {
      ...DOWNLOAD_HEADERS,
      "content-type": "application/octet-stream",
      "Content-Disposition": fileDownloadDisposition(fileName),
      "Content-Length": String(statSync(path).size),
    },
  });
}
