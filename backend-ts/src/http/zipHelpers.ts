export { buildZip, fileDownloadResponse, parseCsvIds, zipResponse } from "../modules/storage/downloads.ts";

export function zipDownloadSafe(value: string, fallback: string): string {
  return value.replace(/[\\/:*?"<>|]+/g, "_") || fallback;
}
