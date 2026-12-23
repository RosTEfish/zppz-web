import { crc32 } from "node:zlib";
import { readFileSync, statSync } from "node:fs";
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

export type ZipEntry = { name: string; data: Buffer; stored?: boolean };

function dosDateTime(date = new Date()): { time: number; date: number } {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const dosDate = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, date: dosDate };
}

function u16(value: number): Buffer {
  const buf = Buffer.alloc(2);
  buf.writeUInt16LE(value);
  return buf;
}

function u32(value: number): Buffer {
  const buf = Buffer.alloc(4);
  buf.writeUInt32LE(value >>> 0);
  return buf;
}

/** Build a ZIP archive. Media defaults to stored; text can be deflated. */
export function buildZip(entries: ZipEntry[]): Buffer {
  const { time, date } = dosDateTime();
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const data = entry.data;
    const stored = entry.stored !== false;
    let payload: Buffer = data;
    if (!stored) {
      const deflated = Bun.deflateSync(new Uint8Array(data));
      payload = Buffer.alloc(deflated.byteLength);
      payload.set(deflated);
    }
    const method = stored ? 0 : 8;
    const crc = crc32(data) >>> 0;
    const local = Buffer.concat([
      Buffer.from("PK\u0003\u0004"),
      u16(20),
      u16(0),
      u16(method),
      u16(time),
      u16(date),
      u32(crc),
      u32(payload.length),
      u32(data.length),
      u16(name.length),
      u16(0),
      name,
      payload,
    ] as Uint8Array[]);
    const central = Buffer.concat([
      Buffer.from("PK\u0001\u0002"),
      u16(20),
      u16(20),
      u16(0),
      u16(method),
      u16(time),
      u16(date),
      u32(crc),
      u32(payload.length),
      u32(data.length),
      u16(name.length),
      u16(0),
      u16(0),
      u16(0),
      u16(0),
      u32(0),
      u32(offset),
      name,
    ]);
    locals.push(local);
    centrals.push(central);
    offset += local.length;
  }
  const centralDir = Buffer.concat(centrals);
  const eocd = Buffer.concat([
    Buffer.from("PK\u0005\u0006"),
    u16(0),
    u16(0),
    u16(entries.length),
    u16(entries.length),
    u32(centralDir.length),
    u32(offset),
    u16(0),
  ]);
  return Buffer.concat([...locals, centralDir, eocd]);
}

export function zipResponse(bytes: Buffer, fileName: string, downloadToken?: string | null): Response {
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

export function fileDownloadResponse(path: string, fileName: string): Response {
  const bytes = readFileSync(path);
  return new Response(bytes, {
    headers: {
      ...DOWNLOAD_HEADERS,
      "content-type": "application/octet-stream",
      "Content-Disposition": contentDisposition(fileName),
      "Content-Length": String(statSync(path).size),
    },
  });
}
