import { ValidationError } from "elysia";
import type { ValidationIssue } from "../core/errors.ts";

function schemaRecord(schema: unknown): Record<string, unknown> {
  return schema && typeof schema === "object" ? (schema as Record<string, unknown>) : {};
}

function literalValues(spec: Record<string, unknown>): Array<string | number | boolean> {
  if (typeof spec.const === "string" || typeof spec.const === "number" || typeof spec.const === "boolean") return [spec.const];
  return Array.isArray(spec.anyOf) ? spec.anyOf.flatMap((option) => literalValues(schemaRecord(option))) : [];
}

function literalList(literals: Array<string | number | boolean>): string {
  const parts = literals.map((literal) => (typeof literal === "string" ? `'${literal}'` : String(literal)));
  if (parts.length <= 1) return parts[0] ?? "";
  return `${parts.slice(0, -1).join(", ")} or ${parts[parts.length - 1]}`;
}

function messageFor(schema: unknown, value: unknown, fallback: string): string {
  const spec = schemaRecord(schema);
  const literals = literalValues(spec);
  if (literals.length) return `Input should be ${literalList(literals)}`;
  const isString = spec.type === "string" || fallback === "Expected string";
  if (isString) {
    if (typeof value !== "string") return "Input should be a valid string";
    if (typeof spec.minLength === "number" && value.length < spec.minLength) {
      return `String should have at least ${spec.minLength} character${spec.minLength === 1 ? "" : "s"}`;
    }
    if (typeof spec.maxLength === "number" && value.length > spec.maxLength) {
      return `String should have at most ${spec.maxLength} character${spec.maxLength === 1 ? "" : "s"}`;
    }
    return fallback;
  }
  const numeric =
    spec.type === "integer" ||
    spec.type === "number" ||
    spec.format === "numeric" ||
    fallback.includes("union") ||
    fallback.includes("integer") ||
    fallback.includes("number");
  if (numeric) {
    if (!Number.isFinite(Number(value)) || !Number.isInteger(Number(value))) {
      return typeof value === "string"
        ? "Input should be a valid integer, unable to parse string as an integer"
        : "Input should be a valid integer";
    }
    const number = Number(value);
    if (typeof spec.minimum === "number" && number < spec.minimum) return `Input should be greater than or equal to ${spec.minimum}`;
    if (typeof spec.maximum === "number" && number > spec.maximum) return `Input should be less than or equal to ${spec.maximum}`;
  }
  return fallback;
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

/** Elysia validation failures in the `{ detail: [{ msg }] }` shape the frontend reads. */
export function fastapiValidationDetail(error: ValidationError): ValidationIssue[] {
  const issues = error.all.length ? error.all : [{ path: "/", message: error.message, schema: undefined, value: error.value }];
  const seen = new Set<string>();
  const result: ValidationIssue[] = [];
  for (const item of issues) {
    const path = String(item.path ?? "/");
    const value = item.value !== undefined ? item.value : valueAt(error.value, path);
    const msg = value === undefined ? "Field required" : messageFor(item.schema, value, String(item.message ?? "Invalid value"));
    const key = `${path}|${msg}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ msg });
  }
  return result;
}
