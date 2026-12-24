export { buildZip, fileDownloadResponse, parseCsvIds, requireDownloadToken, zipResponse } from "../modules/storage/downloads.ts";

export function zipDownloadSafe(value: string, fallback: string): string {
  return value.replace(/[\\/:*?"<>|]+/g, "_") || fallback;
}
