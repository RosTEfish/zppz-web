import { resolve } from "node:path";
import { discoverBunRoutes, routePattern, type RouteOp } from "./discoverRoutes.ts";

type OpenApiDoc = {
  openapi: string;
  info: Record<string, unknown>;
  paths: Record<string, Record<string, unknown>>;
  components?: Record<string, unknown>;
};

const catalogPath = resolve(import.meta.dir, "../../openapi.snapshot.json");

function catalogOperations(catalog: OpenApiDoc): Map<string, { path: string; method: string; operation: Record<string, unknown> }> {
  const operations = new Map<string, { path: string; method: string; operation: Record<string, unknown> }>();
  for (const [path, methods] of Object.entries(catalog.paths)) {
    for (const [method, operation] of Object.entries(methods)) {
      if (!["get", "post", "put", "patch", "delete"].includes(method)) continue;
      operations.set(`${method.toUpperCase()} ${routePattern(path)}`, {
        path,
        method,
        operation: operation as Record<string, unknown>,
      });
    }
  }
  return operations;
}

function plainSchema(schema: unknown): Record<string, unknown> | null {
  if (!schema || typeof schema !== "object") return null;
  return openApiSchema(JSON.parse(JSON.stringify(schema))) as Record<string, unknown>;
}

function isNumericBranch(schema: unknown): boolean {
  if (!schema || typeof schema !== "object") return false;
  const spec = schema as Record<string, unknown>;
  if (spec.format === "numeric" || spec.format === "integer" || spec.type === "number" || spec.type === "integer") return true;
  return Array.isArray(spec.anyOf) && spec.anyOf.length > 0 && spec.anyOf.every(isNumericBranch);
}

function numericBounds(schema: Record<string, unknown>): Record<string, unknown> {
  const bounds: Record<string, unknown> = {};
  for (const key of ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"]) {
    if (schema[key] != null) bounds[key] = schema[key];
  }
  if (Array.isArray(schema.anyOf)) {
    for (const branch of schema.anyOf) {
      if (branch && typeof branch === "object") Object.assign(bounds, numericBounds(branch as Record<string, unknown>));
    }
  }
  return bounds;
}

function openApiSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(openApiSchema);
  if (!schema || typeof schema !== "object") return schema;
  const spec = schema as Record<string, unknown>;
  if (Array.isArray(spec.anyOf) && spec.anyOf.length > 0 && spec.anyOf.every(isNumericBranch)) {
    return { type: "integer", ...numericBounds(spec) };
  }
  if (spec.format === "binary") return { type: "string", format: "binary" };
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(spec)) {
    if (key === "properties" && value && typeof value === "object") {
      next.properties = Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([name, child]) => [name, openApiSchema(child)]));
    } else if (key === "items" || key === "anyOf" || key === "additionalProperties") {
      next[key] = openApiSchema(value);
    } else {
      next[key] = value;
    }
  }
  return next;
}

function overlayRouteSchemas(operation: Record<string, unknown>, route: RouteOp, path: string): Record<string, unknown> {
  const next = { ...operation };
  const hooks = route.hooks ?? {};
  const body = plainSchema(hooks.body);
  if (body) {
    const multipart = body.properties && typeof body.properties === "object" && "file" in (body.properties as Record<string, unknown>);
    next.requestBody = {
      required: Array.isArray(body.required) ? body.required.length > 0 : true,
      content: {
        [multipart ? "multipart/form-data" : "application/json"]: { schema: body },
      },
    };
  }
  const parameters: Array<Record<string, unknown>> = [];
  const params = plainSchema(hooks.params);
  const catalogParams = Array.isArray(operation.parameters) ? (operation.parameters as Array<Record<string, unknown>>) : [];
  const catalogPathNames = [...path.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]!);
  if (params?.properties && typeof params.properties === "object") {
    const entries = Object.entries(params.properties as Record<string, unknown>);
    entries.forEach(([name, schema], index) => {
      const catalogName = catalogPathNames[index] ?? catalogParams.find((item) => item.in === "path" && item.name === name)?.name ?? name;
      parameters.push({ name: String(catalogName), in: "path", required: true, schema });
    });
  } else {
    for (const item of catalogParams) {
      if (item.in === "path") parameters.push(item);
    }
  }
  const query = plainSchema(hooks.query);
  if (query?.properties && typeof query.properties === "object") {
    const required = new Set(Array.isArray(query.required) ? query.required.map(String) : []);
    for (const [name, schema] of Object.entries(query.properties as Record<string, unknown>)) {
      parameters.push({ name, in: "query", required: required.has(name), schema });
    }
  }
  if (parameters.length) next.parameters = parameters;
  return next;
}

export async function buildOpenApiDocument(): Promise<OpenApiDoc> {
  const catalog = JSON.parse(await Bun.file(catalogPath).text()) as OpenApiDoc;
  const discovered = discoverBunRoutes();
  const discoveredByPattern = new Map(discovered.map((route) => [`${route.method} ${routePattern(route.path)}`, route]));
  const catalogOps = catalogOperations(catalog);
  const paths: Record<string, Record<string, unknown>> = {};

  for (const [key, entry] of catalogOps) {
    const route = discoveredByPattern.get(key);
    if (!route) continue;
    paths[entry.path] ??= {};
    paths[entry.path]![entry.method] = overlayRouteSchemas(entry.operation, route, entry.path);
  }

  if (!Object.keys(paths).length) {
    throw new Error("Bun route inventory produced an empty OpenAPI document");
  }

  return {
    openapi: catalog.openapi,
    info: {
      ...catalog.info,
      title: "ZPPZ-web",
      description: "Generated from the Bun backend route inventory. Request schemas come from the Elysia route definitions.",
    },
    paths,
    components: catalog.components,
  };
}
