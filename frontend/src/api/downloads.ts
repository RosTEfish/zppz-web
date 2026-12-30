import { BlobWriter, configure, Uint8ArrayReader, ZipWriter } from "@zip.js/zip.js";
import type { components } from "./generated";
import { API_PREFIX, apiRequest } from "./base";
import { DOWNLOAD_CONFIRMATION_SECONDS, DOWNLOAD_COOKIE_PREFIX } from "../../../shared/contracts.ts";

type DownloadPreparation = components["schemas"]["DownloadPreparation"];
type DownloadTarget = Pick<DownloadPreparation, "download_url" | "file_name">;

configure({ useWebWorkers: false });

function triggerBrowserDownload(preparation: DownloadTarget): void {
  const anchor = document.createElement("a");
  anchor.href = preparation.download_url;
  anchor.download = preparation.file_name;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

const DOWNLOAD_START_TIMEOUT_MS = DOWNLOAD_CONFIRMATION_SECONDS * 1000;
const DOWNLOAD_COOKIE_POLL_MS = 100;

function createDownloadToken(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}

function addDownloadToken(downloadUrl: string, token: string): string {
  const url = new URL(downloadUrl, window.location.origin);
  url.searchParams.set("download_token", token);
  return url.origin === window.location.origin ? `${url.pathname}${url.search}${url.hash}` : url.toString();
}

function clearDownloadConfirmation(cookieName: string): void {
  const secure = window.location.protocol === "https:" ? "; Secure" : "";
  document.cookie = `${cookieName}=; Max-Age=0; Path=/; SameSite=Lax${secure}`;
}

function waitForDownloadConfirmation(token: string): Promise<void> {
  const cookieName = `${DOWNLOAD_COOKIE_PREFIX}${token}`;
  return new Promise((resolve, reject) => {
    let intervalId: number | undefined;
    let timeoutId: number | undefined;
    const cleanup = () => {
      if (intervalId !== undefined) window.clearInterval(intervalId);
      if (timeoutId !== undefined) window.clearTimeout(timeoutId);
    };
    const check = () => {
      const confirmed = document.cookie.split("; ").some((item) => item === `${cookieName}=1`);
      if (!confirmed) return;
      cleanup();
      clearDownloadConfirmation(cookieName);
      resolve();
    };
    intervalId = window.setInterval(check, DOWNLOAD_COOKIE_POLL_MS);
    timeoutId = window.setTimeout(() => {
      cleanup();
      clearDownloadConfirmation(cookieName);
      reject(new Error("浏览器未确认下载开始，请检查下载拦截设置后重试"));
    }, DOWNLOAD_START_TIMEOUT_MS);
    check();
  });
}

/** Trigger a download with a confirmation cookie and wait until the browser starts it. */
async function triggerConfirmedDownload(preparation: DownloadPreparation): Promise<void> {
  const token = createDownloadToken();
  triggerBrowserDownload({ download_url: addDownloadToken(preparation.download_url, token), file_name: preparation.file_name });
  await waitForDownloadConfirmation(token);
}

export async function downloadDirect(path: string, fileName: string): Promise<void> {
  triggerBrowserDownload({ download_url: `${API_PREFIX}${path}`, file_name: fileName });
}

export async function downloadPrepared(metadataPath: string, waitForBrowserStart = false): Promise<void> {
  const preparation = await apiRequest<DownloadPreparation>(metadataPath);
  if (!waitForBrowserStart) {
    triggerBrowserDownload(preparation);
    return;
  }
  await triggerConfirmedDownload(preparation);
}

async function storedZip(entries: { name: string; data: Uint8Array }[]): Promise<Blob> {
  const writer = new ZipWriter(new BlobWriter("application/zip"), { level: 0 });
  for (const entry of entries) {
    await writer.add(entry.name, new Uint8ArrayReader(entry.data));
  }
  return writer.close();
}

export async function downloadRemoteFiles(metadataPath: string): Promise<void> {
  const preparation = await apiRequest<DownloadPreparation>(metadataPath);
  if (preparation.files?.length) {
    const entries: { name: string; data: Uint8Array }[] = [];
    for (const file of preparation.files) {
      const response = await fetch(file.download_url);
      if (!response.ok) throw new Error("谱面下载失败，请稍后重试");
      entries.push({ name: file.file_name, data: new Uint8Array(await response.arrayBuffer()) });
    }
    const blob = await storedZip(entries);
    const url = URL.createObjectURL(blob);
    triggerBrowserDownload({
      download_url: url,
      file_name: preparation.file_name.endsWith(".zip") ? preparation.file_name : "guess-charts.zip",
    });
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    return;
  }
  await triggerConfirmedDownload(preparation);
}
