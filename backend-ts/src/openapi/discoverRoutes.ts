import { createRoutesApp } from "../http/routes/index.ts";

export type RouteOp = { method: string; path: string; hooks?: Record<string, unknown> };

const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);

function openApiPath(path: string): string {
  if (path === "/*") return "/{path}";
  if (path === "/assets/*") return "/assets/{path}";
  return path.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, "{$1}");
}

/**
 * Route inventory from the route modules only. Does not call createApp, read
 * settings, check migrations, or open the database.
 */
export function discoverBunRoutes(app = createRoutesApp()): RouteOp[] {
  const ops = new Map<string, RouteOp>();
  for (const route of app.routes) {
    const method = String(route.method ?? "").toUpperCase();
    if (!HTTP_METHODS.has(method)) continue;
    const path = openApiPath(String(route.path ?? ""));
    if (!path.startsWith("/")) continue;
    ops.set(`${method} ${path}`, { method, path, hooks: route.hooks as Record<string, unknown> | undefined });
  }
  return [...ops.values()].sort((left, right) => left.path.localeCompare(right.path) || left.method.localeCompare(right.method));
}

export function routePattern(path: string): string {
  return path.replace(/\{[^}]+\}/g, "{}");
}
