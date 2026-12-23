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

function fastapiIssue(schema: unknown, value: unknown, fallback: string): { type: string; msg: string } {
  const spec = schemaRecord(schema);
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
  }
  return { type: "value_error", msg: fallback };
}

export function fastapiValidationDetail(error: ValidationError): ValidationIssue[] {
  const type = String(error.type || "body");
  const issues = error.all.length ? error.all : [{ path: "/", message: error.message, schema: undefined, value: error.value }];
  const mapped = issues.map((item) => {
    const path = String(item.path ?? "/");
    const value = item.value !== undefined ? item.value : valueAt(error.value, path);
    if (value === undefined) {
      return { type: "missing", loc: locFrom(type, path), msg: "Field required", input: error.value };
    }
    const issue = fastapiIssue(item.schema, value, String(item.message ?? "Invalid value"));
    return {
      type: issue.type,
      loc: locFrom(type, path),
      msg: issue.msg,
      input: value,
    };
  });
  const seen = new Set<string>();
  return mapped.filter((item) => {
    const key = `${item.type}|${item.loc.join(".")}|${item.msg}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
