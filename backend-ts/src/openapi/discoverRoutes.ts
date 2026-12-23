import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export type RouteOp = { method: string; path: string };

const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);

function sourceFiles(): string[] {
  const root = resolve(import.meta.dir, "..");
  return [resolve(root, "http/app.ts"), resolve(root, "http/remainingRoutes.ts"), resolve(root, "http/moreRoutes.ts")];
}

function add(ops: Map<string, RouteOp>, method: string, path: string): void {
  const normalizedMethod = method.toUpperCase();
  if (!HTTP_METHODS.has(normalizedMethod)) return;
  if (!path.startsWith("/")) return;
  ops.set(`${normalizedMethod} ${path}`, { method: normalizedMethod, path });
}

export function discoverBunRoutes(sources = sourceFiles().map((path) => readFileSync(path, "utf8"))): RouteOp[] {
  const ops = new Map<string, RouteOp>();
  add(ops, "GET", "/");
  add(ops, "GET", "/{path}");
  add(ops, "GET", "/health");
  for (const text of sources) {
    for (const match of text.matchAll(/\.(get|post|put|patch|delete)\(\s*"(\/[^"]*)"/g)) {
      const raw = match[2] === "/*" ? "/{path}" : match[2] === "/assets/*" ? "/assets/{path}" : match[2]!;
      const path = raw.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, "{}").replace(/\/\*$/, "/{}");
      if (path.includes("*")) continue;
      add(ops, match[1]!, path);
    }
  }
  return [...ops.values()].sort((left, right) => left.path.localeCompare(right.path) || left.method.localeCompare(right.method));
}

export function routePattern(path: string): string {
  return path.replace(/\{[^}]+\}/g, "{}");
}
