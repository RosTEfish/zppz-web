export class ApiError extends Error {
  status: number;
  detail: unknown;
  headers?: Record<string, string>;

  constructor(status: number, detail: unknown, headers?: Record<string, string>) {
    super(typeof detail === "string" ? detail : "error");
    this.status = status;
    this.detail = detail;
    this.headers = headers;
  }
}

/** Error items only keep `msg`, which is what the frontend displays. */
export type ValidationIssue = { msg: string };

export function missingField(_key: string, _input?: unknown): ValidationIssue {
  return { msg: "Field required" };
}

export function validationError(messages: string[] | ValidationIssue[]): ApiError {
  if (messages.length && typeof messages[0] !== "string") {
    return new ApiError(422, messages);
  }
  return new ApiError(
    422,
    (messages as string[]).map((msg) => ({ msg })),
  );
}

export function errorBody(detail: unknown): { detail: unknown } {
  return { detail };
}
