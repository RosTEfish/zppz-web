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

export function validationError(messages: string[]): ApiError {
  return new ApiError(
    422,
    messages.map((msg) => ({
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
