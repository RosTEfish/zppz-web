import { resolve } from "node:path";
import { discoverBunRoutes, routePattern } from "./discoverRoutes.ts";

type OpenApiDoc = {
  openapi: string;
  info: Record<string, unknown>;
  paths: Record<string, Record<string, unknown>>;
  components?: Record<string, unknown>;
};

const catalogPath = resolve(import.meta.dir, "../../openapi.snapshot.json");

function catalogOperations(catalog: OpenApiDoc): Map<string, { path: string; method: string; operation: unknown }> {
  const operations = new Map<string, { path: string; method: string; operation: unknown }>();
  for (const [path, methods] of Object.entries(catalog.paths)) {
    for (const [method, operation] of Object.entries(methods)) {
      if (!["get", "post", "put", "patch", "delete"].includes(method)) continue;
      operations.set(`${method.toUpperCase()} ${routePattern(path)}`, { path, method, operation });
    }
  }
  return operations;
}

export async function buildOpenApiDocument(): Promise<OpenApiDoc> {
  const catalog = JSON.parse(await Bun.file(catalogPath).text()) as OpenApiDoc;
  const discovered = discoverBunRoutes();
  const discoveredPatterns = new Set(discovered.map((route) => `${route.method} ${routePattern(route.path)}`));
  const catalogOps = catalogOperations(catalog);
  const paths: Record<string, Record<string, unknown>> = {};

  for (const [key, entry] of catalogOps) {
    if (!discoveredPatterns.has(key)) continue;
    paths[entry.path] ??= {};
    paths[entry.path]![entry.method] = entry.operation;
  }

  if (!Object.keys(paths).length) {
    throw new Error("Bun route inventory produced an empty OpenAPI document");
  }

  return {
    openapi: catalog.openapi,
    info: {
      ...catalog.info,
      title: "ZPPZ-web",
      description: "Generated from the Bun backend route inventory. Operation schemas follow the contest API contract.",
    },
    paths,
    components: catalog.components,
  };
}
