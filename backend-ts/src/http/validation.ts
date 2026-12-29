import { ValidationError } from "elysia";
import type { ValidationIssue } from "../core/errors.ts";

function locRoot(type: string): string {
  if (type === "params") return "path";
  if (type === "query") return "query";
  if (type === "headers" || type === "header") return "header";
  if (type === "cookie") return "cookie";
  return "body";
}

function locFrom(type: string, path: string): Array<string | number> {
  const parts = path
    .split("/")
    .filter(Boolean)
    .map((part) => (/^\d+$/.test(part) ? Number(part) : part));
  return [locRoot(type), ...parts];
}

function valueAt(root: unknown, path: string): unknown {
  if (!path || path === "/") return root;
  let current: unknown = root;
  for (const part of path.split("/").filter(Boolean)) {
    if (current == null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function schemaRecord(schema: unknown): Record<string, unknown> {
  return schema && typeof schema === "object" ? (schema as Record<string, unknown>) : {};
}

function literalValues(spec: Record<string, unknown>): string[] {
  if (typeof spec.const === "string") return [spec.const];
  return Array.isArray(spec.anyOf) ? spec.anyOf.flatMap((option) => literalValues(schemaRecord(option))) : [];
}

function fastapiIssue(schema: unknown, value: unknown, fallback: string): { type: string; msg: string } {
  const spec = schemaRecord(schema);
  const literals = literalValues(spec);
  if (literals.length) return { type: "literal_error", msg: `Input should be one of: ${literals.join(", ")}` };
  if (spec.type === "string" || fallback === "Expected string") {
    if (typeof value !== "string") return { type: "string_type", msg: "Input should be a valid string" };
    if (typeof spec.minLength === "number" && value.length < spec.minLength) {
      return {
        type: "string_too_short",
        msg: `String should have at least ${spec.minLength} character${spec.minLength === 1 ? "" : "s"}`,
      };
    }
    if (typeof spec.maxLength === "number" && value.length > spec.maxLength) {
      return {
        type: "string_too_long",
        msg: `String should have at most ${spec.maxLength} character${spec.maxLength === 1 ? "" : "s"}`,
      };
    }
  }
  if (spec.type === "integer" || spec.type === "number" || spec.format === "numeric" || fallback.includes("union") || fallback.includes("integer") || fallback.includes("number")) {
    if (!Number.isFinite(Number(value)) || !Number.isInteger(Number(value))) {
      return {
        type: "int_parsing",
        msg:
          typeof value === "string"
            ? "Input should be a valid integer, unable to parse string as an integer"
            : "Input should be a valid integer",
      };
    }
    const numeric = Number(value);
    if (typeof spec.minimum === "number" && numeric < spec.minimum) {
      return { type: "greater_than_equal", msg: `Input should be greater than or equal to ${spec.minimum}` };
    }
    if (typeof spec.maximum === "number" && numeric > spec.maximum) {
      return { type: "less_than_equal", msg: `Input should be less than or equal to ${spec.maximum}` };
    }
  }
  return { type: "value_error", msg: fallback };
}

function queryFieldFromRequest(request: Request, value: unknown, schema: unknown): string | null {
  const spec = schemaRecord(schema);
  const params = new URL(request.url).searchParams;
  const candidates: string[] = [];
  for (const [key, raw] of params) {
    if (raw === String(value) || (Number.isFinite(Number(raw)) && Number(raw) === Number(value))) candidates.push(key);
  }
  const failing = candidates.filter((key) => {
    const numeric = Number(params.get(key));
    if (typeof spec.minimum === "number" && numeric < spec.minimum) return true;
    if (typeof spec.maximum === "number" && numeric > spec.maximum) return true;
    return false;
  });
  if (failing.length === 1) return failing[0]!;
  if (candidates.length === 1) return candidates[0]!;
  return failing[0] ?? candidates[0] ?? null;
}

export function fastapiValidationDetail(error: ValidationError, request?: Request): ValidationIssue[] {
  let type = String(error.type || "body");
  // Elysia reports coerced query bounds as type "property" with an empty path.
  if (type === "property") type = "query";
  const issues = error.all.length ? error.all : [{ path: "/", message: error.message, schema: undefined, value: error.value }];
  const mapped = issues.map((item) => {
    let path = String(item.path ?? "/");
    const value = item.value !== undefined ? item.value : valueAt(error.value, path);
    if ((path === "/" || path === "") && type === "query" && request) {
      const field = queryFieldFromRequest(request, value, item.schema);
      if (field) path = `/${field}`;
    }
    if (value === undefined) {
      const contentType = (request?.headers.get("content-type") ?? "").toLowerCase();
      const missingInput = type === "body" && !contentType.includes("application/json") ? null : (error.value ?? null);
      return { type: "missing", loc: locFrom(type, path), msg: "Field required", input: missingInput };
    }
    const issue = fastapiIssue(item.schema, value, String(item.message ?? "Invalid value"));
    const spec = schemaRecord(item.schema);
    const field = path.split("/").filter(Boolean)[0];
    const queryInput = type === "query" && request && field ? new URL(request.url).searchParams.get(field) : null;
    const mappedIssue: ValidationIssue & { ctx?: Record<string, number> } = {
      type: issue.type,
      loc: locFrom(type, path),
      msg: issue.msg,
      input: type === "query" ? (queryInput ?? (value != null ? String(value) : value)) : value,
    };
    if (issue.type === "greater_than_equal" && typeof spec.minimum === "number") mappedIssue.ctx = { ge: spec.minimum };
    if (issue.type === "less_than_equal" && typeof spec.maximum === "number") mappedIssue.ctx = { le: spec.maximum };
    return mappedIssue;
  });
  const seen = new Set<string>();
  return mapped.filter((item) => {
    const key = `${item.type}|${item.loc.join(".")}|${item.msg}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
