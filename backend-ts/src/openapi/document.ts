import { discoverBunRoutes, type RouteOp } from "./discoverRoutes.ts";
import { operationMetadata, type OperationMeta } from "./operationMetadata.ts";
import { componentSchemas } from "./schemas.ts";

type OpenApiDoc = {
  openapi: string;
  info: Record<string, unknown>;
  paths: Record<string, Record<string, unknown>>;
  components?: Record<string, unknown>;
};

const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const BINARY_SCHEMA = { type: "string", format: "binary" };

function jsonSchema(value: unknown): Record<string, unknown> {
  const parsed = JSON.parse(JSON.stringify(value ?? {}));
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
}

function hasBinaryProperty(schema: Record<string, unknown>): boolean {
  const properties = schema.properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return false;
  return Object.values(properties as Record<string, unknown>).some((property) => {
    if (!property || typeof property !== "object") return false;
    const record = property as Record<string, unknown>;
    return record.format === "binary" || record.default === "File";
  });
}

function requestBodyFrom(route: RouteOp, meta: OperationMeta | undefined): Record<string, unknown> | undefined {
  const body = route.hooks?.body;
  if (!body) return undefined;
  const schema = jsonSchema(body);
  const contentType = meta?.requestContentType ?? (hasBinaryProperty(schema) ? "multipart/form-data" : "application/json");
  return {
    required: true,
    content: { [contentType]: { schema } },
  };
}

function parametersFrom(schemaValue: unknown, location: "path" | "query"): Array<Record<string, unknown>> {
  const schema = jsonSchema(schemaValue);
  const properties = schema.properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return [];
  const required = new Set(Array.isArray(schema.required) ? schema.required.map(String) : []);
  return Object.entries(properties as Record<string, unknown>)
    .map(([name, value]) => {
      const parameter: Record<string, unknown> = {
        name,
        in: location,
        required: location === "path" ? true : required.has(name),
        schema: jsonSchema(value),
      };
      return parameter;
    });
}

function fileResponse(type: string, description = "Successful Response"): Record<string, unknown> {
  return { description, content: { [type]: { schema: BINARY_SCHEMA } } };
}

function responseOverrides(method: string, path: string): Record<string, unknown> | null {
  if (method !== "GET") return null;
  if (path === "/api/v1/events") {
    return { "200": { description: "Successful Response", content: { "text/event-stream": { schema: { type: "string" } } } } };
  }
  if (path === "/api/v1/admin/metrics") {
    return { "200": { description: "Successful Response", content: { "text/plain; version=0.0.4; charset=utf-8": { schema: { type: "string" } } } } };
  }
  if (path === "/api/v1/admin/song-pool/export.csv") {
    return { "200": { description: "Successful Response", content: { "text/csv; charset=utf-8": { schema: { type: "string" } } } } };
  }
  if (path === "/api/v1/assets/rule/download" || path === "/api/v1/assets/rule/view") {
    return { "200": fileResponse("application/pdf") };
  }
  if (path === "/api/v1/assets/banlist/download") {
    return { "200": fileResponse("application/octet-stream") };
  }
  if (
    path === "/api/v1/assets/backgrounds/{file_name}" ||
    path === "/api/v1/assets/guess-covers/{file_name}" ||
    /^\/api\/v1\/guess-(?:game|archive)\/charts\/\{chart_id\}\/cover(?:-thumb)?$/.test(path) ||
    path === "/api/v1/integrations/webhook-assets/{asset_id}"
  ) {
    return { "200": fileResponse("image/png") };
  }
  if (path.endsWith("/download.zip")) {
    return { "200": fileResponse("application/zip") };
  }
  if (
    /^\/api\/v1\/(?:submissions|admin\/submissions)\/\{submission_id\}\/download$/.test(path) ||
    /^\/api\/v1\/guess-(?:game|archive)\/charts\/\{chart_id\}\/download$/.test(path) ||
    path === "/api/v1/preview-assets/{signed_token}"
  ) {
    return { "200": fileResponse("application/octet-stream") };
  }
  if (path === "/api/v1/openapi.json") {
    return { "200": { description: "Successful Response", content: { "application/json": { schema: { type: "object" } } } } };
  }
  return null;
}

function buildOperation(route: RouteOp, path: string): Record<string, unknown> {
  const method = route.method.toUpperCase();
  const key = `${method} ${path}`;
  const meta = operationMetadata[key];
  const operation: Record<string, unknown> = {};
  if (meta?.summary) operation.summary = meta.summary;
  if (meta?.description) operation.description = meta.description;
  if (meta?.tags) operation.tags = meta.tags;
  if (meta?.deprecated) operation.deprecated = true;
  const requestBody = requestBodyFrom(route, meta);
  if (requestBody) operation.requestBody = requestBody;
  const parameters = [
    ...parametersFrom(route.hooks?.params, "path"),
    ...parametersFrom(route.hooks?.query, "query"),
  ];
  if (parameters.length) operation.parameters = parameters;
  const overrides = responseOverrides(method, path);
  if (overrides) {
    operation.responses = overrides;
  } else if (meta?.responses && Object.keys(meta.responses).length) {
    operation.responses = meta.responses;
  } else {
    operation.responses = { "200": { description: "Successful Response", content: { "application/json": { schema: {} } } } };
  }
  return operation;
}

export async function buildOpenApiDocument(): Promise<OpenApiDoc> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of discoverBunRoutes()) {
    if (!HTTP_METHODS.has(route.method.toUpperCase())) continue;
    const path = route.path;
    paths[path] ??= {};
    paths[path]![route.method.toLowerCase()] = buildOperation(route, path);
  }
  if (!Object.keys(paths).length) {
    throw new Error("Bun route inventory produced an empty OpenAPI document");
  }
  return {
    openapi: "3.1.0",
    info: {
      title: "ZPPZ-web",
      version: "0.1.0",
      description: "Generated from the Bun backend route inventory and Elysia route declarations.",
    },
    paths,
    components: { schemas: componentSchemas },
  };
}

/** The Bun-generated OpenAPI document served at /api/v1/openapi.json. */
export async function openApiDocumentText(): Promise<string> {
  return `${JSON.stringify(await buildOpenApiDocument())}\n`;
}
