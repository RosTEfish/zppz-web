import { API_PREFIX, apiRequest } from "./base";
import { ApiError, errorMessage } from "./client";
import type { components } from "./generated";
import { ARCHIVE_CONTENT_TYPES, DEFAULT_MAX_UPLOAD_MB } from "../../../shared/contracts.ts";

type SubmissionUploadIntent = components["schemas"]["SubmissionUploadIntentRead"];
type SubmissionProcessingJob = components["schemas"]["SubmissionProcessingJobRead"];

export interface SubmissionUploadProgress {
  phase: "preparing" | "uploading" | "confirming";
  loaded: number;
  total: number;
  percent: number;
  bytesPerSecond: number;
  etaSeconds: number | null;
}

export interface SubmissionUploadOptions {
  signal?: AbortSignal;
  onProgress?: (progress: SubmissionUploadProgress) => void;
}

export { ARCHIVE_CONTENT_TYPES };
export const MAX_UPLOAD_BYTES = DEFAULT_MAX_UPLOAD_MB * 1024 * 1024;

export function submissionContentType(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  const extension = dot >= 0 ? fileName.slice(dot).toLowerCase() : "";
  const contentType = (ARCHIVE_CONTENT_TYPES as Record<string, string>)[extension];
  if (!contentType) throw new Error("仅支持 ZIP、7Z 和 RAR 投稿压缩包");
  return contentType;
}

function validateSubmissionFile(file: File): string {
  const contentType = submissionContentType(file.name);
  if (file.size <= 0) throw new Error("投稿文件不能为空");
  if (file.size > MAX_UPLOAD_BYTES) throw new Error(`投稿文件不能超过 ${DEFAULT_MAX_UPLOAD_MB} MB`);
  return contentType;
}

function abortedUploadError(): DOMException {
  return new DOMException("上传已取消", "AbortError");
}

function reportUploadProgress(
  file: File,
  options: SubmissionUploadOptions,
  samples: Array<{ at: number; loaded: number }>,
  lastUiUpdate: { value: number },
  event: ProgressEvent,
) {
  const now = performance.now();
  samples.push({ at: now, loaded: event.loaded });
  while (samples.length > 1 && samples[0]!.at < now - 3000) samples.shift();
  if (now - lastUiUpdate.value < 250 && event.loaded < event.total) return;
  lastUiUpdate.value = now;
  const first = samples[0];
  const elapsedSeconds = first ? Math.max((now - first.at) / 1000, 0.001) : 0;
  const bytesPerSecond = first ? Math.max((event.loaded - first.loaded) / elapsedSeconds, 0) : 0;
  const total = event.lengthComputable ? event.total : file.size;
  const remaining = Math.max(total - event.loaded, 0);
  options.onProgress?.({
    phase: "uploading",
    loaded: event.loaded,
    total,
    percent: total > 0 ? Math.min((event.loaded / total) * 100, 100) : 0,
    bytesPerSecond,
    etaSeconds: bytesPerSecond > 0 ? remaining / bytesPerSecond : null,
  });
}

function confirmingProgress(file: File): SubmissionUploadProgress {
  return {
    phase: "confirming",
    loaded: file.size,
    total: file.size,
    percent: 100,
    bytesPerSecond: 0,
    etaSeconds: null,
  };
}

function putSubmissionFile(
  intent: SubmissionUploadIntent,
  file: File,
  options: SubmissionUploadOptions,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const samples: Array<{ at: number; loaded: number }> = [];
    const lastUiUpdate = { value: 0 };
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener("abort", abort);
      callback();
    };
    const abort = () => {
      xhr.abort();
      finish(() => reject(abortedUploadError()));
    };
    xhr.open(intent.method, intent.upload_url, true);
    xhr.timeout = 30 * 60 * 1000;
    xhr.withCredentials = intent.upload_url.startsWith("/");
    Object.entries(intent.headers).forEach(([name, value]) => xhr.setRequestHeader(name, value));
    xhr.upload.onprogress = (event) => reportUploadProgress(file, options, samples, lastUiUpdate, event);
    xhr.onerror = () => finish(() => reject(new Error("对象存储上传网络中断，请检查网络后重试")));
    xhr.ontimeout = () => finish(() => reject(new Error("对象存储上传超时，请重新上传")));
    xhr.onabort = () => finish(() => reject(abortedUploadError()));
    xhr.onload = () => finish(() => {
      if (xhr.status >= 200 && xhr.status < 300) {
        options.onProgress?.(confirmingProgress(file));
        resolve();
        return;
      }
      reject(new Error(xhr.responseText || `对象存储上传失败（HTTP ${xhr.status}）`));
    });
    if (options.signal?.aborted) {
      abort();
      return;
    }
    options.signal?.addEventListener("abort", abort, { once: true });
    xhr.send(file);
  });
}

function intentPaths(intentId: string, adminSubmissionId?: number) {
  const base = adminSubmissionId === undefined
    ? `/submissions/upload-intents/${intentId}`
    : `/admin/submissions/upload-intents/${intentId}`;
  return {
    item: base,
    complete: `${base}/complete`,
    status: `${base}/status`,
  };
}

/** Recover a durable job if the complete response was lost after the server enqueued it. */
async function completeOrRecover(paths: ReturnType<typeof intentPaths>, completionError: unknown): Promise<SubmissionProcessingJob> {
  const readStatus = async () => {
    try {
      return await apiRequest<SubmissionProcessingJob>(paths.status, { cache: "no-store" });
    } catch {
      return null;
    }
  };
  const existing = await readStatus();
  if (existing) return existing;
  try {
    await apiRequest<void>(paths.item, { method: "DELETE" });
  } catch {
    // Already processing: the status endpoint below may still return the job.
  }
  const afterCancel = await readStatus();
  if (afterCancel) return afterCancel;
  throw completionError;
}

export async function uploadSubmissionThroughIntent(
  payload: Record<string, unknown>,
  file: File,
  adminSubmissionId?: number,
  options: SubmissionUploadOptions = {},
): Promise<SubmissionProcessingJob> {
  const content_type = validateSubmissionFile(file);
  options.onProgress?.({
    phase: "preparing",
    loaded: 0,
    total: file.size,
    percent: 0,
    bytesPerSecond: 0,
    etaSeconds: null,
  });
  const metadata = { ...payload, file_name: file.name, file_size: file.size, content_type };
  const createBase = adminSubmissionId === undefined
    ? "/submissions/upload-intents"
    : `/admin/submissions/${adminSubmissionId}/upload-intents`;
  const intent = await apiRequest<SubmissionUploadIntent>(createBase, { method: "POST", body: JSON.stringify(metadata) });
  const paths = intentPaths(intent.id, adminSubmissionId);
  try {
    await putSubmissionFile(intent, file, options);
  } catch (error) {
    await apiRequest<void>(paths.item, { method: "DELETE" }).catch(() => undefined);
    throw error;
  }
  try {
    return await apiRequest<SubmissionProcessingJob>(paths.complete, { method: "POST" });
  } catch (completionError) {
    return completeOrRecover(paths, completionError);
  }
}

function readXhrPayload(xhr: XMLHttpRequest): unknown {
  const text = xhr.responseText;
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

type AdminChartListItem = { id: number; source_submission_id?: number | null };

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function timeoutLikeImportError(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  return error.status >= 500 || error.message === "请求失败" || error.message.startsWith("请求失败（HTTP ");
}

/** ESA may return an empty 524 while the origin is still finishing the import. */
async function recoverImportedCharts<T>(beforeIds: Set<number> | null): Promise<T | null> {
  if (!beforeIds) return null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (attempt > 0) await sleep(1000);
    try {
      const charts = await apiRequest<AdminChartListItem[]>("/admin/guess-game/charts", { cache: "no-store" });
      const added = charts.filter((chart) => !beforeIds.has(chart.id));
      if (added.length) {
        return { archive_id: Number(added[0]?.source_submission_id ?? 0), charts: added } as T;
      }
    } catch {
      // Keep polling: the import response may have been cut while origin is still writing.
    }
  }
  return null;
}

/** Multipart admin chart import. Uses XHR so the browser can report upload progress. */
export async function importAdminCharts<T>(
  file: File,
  options: SubmissionUploadOptions = {},
): Promise<T> {
  if (file.size <= 0) throw new Error("谱面压缩包不能为空");
  if (file.size > MAX_UPLOAD_BYTES) throw new Error(`谱面压缩包不能超过 ${DEFAULT_MAX_UPLOAD_MB} MB`);
  options.onProgress?.({
    phase: "preparing",
    loaded: 0,
    total: file.size,
    percent: 0,
    bytesPerSecond: 0,
    etaSeconds: null,
  });
  let beforeIds: Set<number> | null = null;
  try {
    const before = await apiRequest<AdminChartListItem[]>("/admin/guess-game/charts", { cache: "no-store" });
    beforeIds = new Set(before.map((chart) => chart.id));
  } catch {
    beforeIds = null;
  }
  const form = new FormData();
  form.set("file", file);
  try {
    return await new Promise<T>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const samples: Array<{ at: number; loaded: number }> = [];
      const lastUiUpdate = { value: 0 };
      let settled = false;
      const finish = (callback: () => void) => {
        if (settled) return;
        settled = true;
        options.signal?.removeEventListener("abort", abort);
        callback();
      };
      const abort = () => {
        xhr.abort();
        finish(() => reject(abortedUploadError()));
      };
      xhr.open("POST", `${API_PREFIX}/admin/guess-game/charts/import`, true);
      xhr.timeout = 30 * 60 * 1000;
      xhr.withCredentials = true;
      xhr.upload.onprogress = (event) => reportUploadProgress(file, options, samples, lastUiUpdate, event);
      xhr.upload.onload = () => options.onProgress?.(confirmingProgress(file));
      xhr.onerror = () => finish(() => reject(new Error("谱面上传网络中断，请检查网络后重试")));
      xhr.ontimeout = () => finish(() => reject(new Error("谱面上传超时，请重新上传")));
      xhr.onabort = () => finish(() => reject(abortedUploadError()));
      xhr.onload = () => finish(() => {
        const payload = readXhrPayload(xhr);
        if (xhr.status >= 200 && xhr.status < 300) {
          options.onProgress?.(confirmingProgress(file));
          resolve(payload as T);
          return;
        }
        const message = errorMessage(payload);
        reject(new ApiError(message === "请求失败" ? `请求失败（HTTP ${xhr.status}）` : message, xhr.status, payload));
      });
      if (options.signal?.aborted) {
        abort();
        return;
      }
      options.signal?.addEventListener("abort", abort, { once: true });
      xhr.send(form);
    });
  } catch (error) {
    if (timeoutLikeImportError(error)) {
      options.onProgress?.(confirmingProgress(file));
      const recovered = await recoverImportedCharts<T>(beforeIds);
      if (recovered) return recovered;
    }
    throw error;
  }
}
