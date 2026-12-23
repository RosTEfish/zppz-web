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

export type ValidationIssue = {
  type: string;
  loc: Array<string | number>;
  msg: string;
  input: unknown;
};

export function missingField(key: string, input: unknown): ValidationIssue {
  return { type: "missing", loc: ["body", key], msg: "Field required", input };
}

export function validationError(messages: string[] | ValidationIssue[]): ApiError {
  if (messages.length && typeof messages[0] !== "string") {
    return new ApiError(422, messages);
  }
  return new ApiError(
    422,
    (messages as string[]).map((msg) => ({
      type: "value_error",
      loc: ["body"],
      msg,
      input: null,
    })),
  );
}

export function errorBody(detail: unknown): { detail: unknown } {
  return { detail };
}
