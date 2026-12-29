export class ApiError extends Error {
  readonly status: number;
  readonly detail: unknown;

  constructor(message: string, status: number, detail: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.detail = detail;
  }
}

/** Read the backend error message: `{ detail: string }` or `{ detail: [{ msg }] }`. */
export function errorMessage(detail: unknown): string {
  if (Array.isArray(detail)) {
    return detail
      .map((item) => typeof item === "object" && item && "msg" in item ? String(item.msg) : String(item))
      .join("；");
  }
  if (typeof detail === "object" && detail && "detail" in detail) return errorMessage(detail.detail);
  return detail ? String(detail) : "请求失败";
}

async function readResponseBody(response: Response): Promise<unknown> {
  if (response.status === 204) return undefined;
  const text = await response.text();
  if (!text) return undefined;
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType || contentType.includes("json")) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return text;
}

/** One thin fetch wrapper for JSON, FormData and abortable requests. */
export async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers);
  const body = options.body;
  if (typeof body === "string" && body.length > 0 && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const response = await globalThis.fetch(path, {
    ...options,
    headers,
    credentials: options.credentials ?? "include",
  });
  const data = await readResponseBody(response);
  if (!response.ok) {
    throw new ApiError(errorMessage(data), response.status, data);
  }
  return data as T;
}
