import { Elysia, ValidationError } from "elysia";
import { getSettings, validatePreview, validateWebhooks } from "../core/config.ts";
import { ApiError, errorBody } from "../core/errors.ts";
import { checkSchemaCurrent } from "../db/migrate.ts";
import { getDb } from "../db/client.ts";
import { recordResponse } from "../modules/observability/contestSignals.ts";
import { reportRequestError } from "../modules/observability/errorTracking.ts";
import { fastapiValidationDetail } from "./validation.ts";
import { gzipSync } from "node:zlib";
import { rangedFileResponse } from "../modules/storage/downloads.ts";
import { createAdminRoutes } from "./routes/admin.ts";
import { createArchiveRoutes } from "./routes/archive.ts";
import { createAssetsRoutes } from "./routes/assets.ts";
import { createAuthRoutes } from "./routes/auth.ts";
import { createBanlistRoutes } from "./routes/banlist.ts";
import { createBootstrapRoutes } from "./routes/bootstrap.ts";
import { createDrawRoutes } from "./routes/draw.ts";
import { createEventsRoutes } from "./routes/events.ts";
import { createFrontendRoutes } from "./routes/frontend.ts";
import { createGuessGameRoutes } from "./routes/guessGame.ts";
import { createMetaRoutes } from "./routes/meta.ts";
import { createPreviewRoutes } from "./routes/preview.ts";
import { createSongPoolRoutes } from "./routes/songPool.ts";
import { createSubmissionRoutes } from "./routes/submissions.ts";
import { createSwapRoutes } from "./routes/swap.ts";
import { createWebhookRoutes } from "./routes/webhooks.ts";

const CORS_METHODS = "DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT, QUERY";
type RegisteredRoute = { method: string; path: string };

function routeMatches(routePath: string, path: string): boolean {
  const requestParts = path.split("/");
  const routeParts = routePath.split("/");
  const wildcard = routePath.endsWith("/*") || routePath === "/*";
  if (path.startsWith("/api/") && wildcard) return false;
  if (!wildcard && routeParts.length !== requestParts.length) return false;
  return routeParts.every((part, index) => {
    if (part === "*") return true;
    if (part.startsWith(":")) return Boolean(requestParts[index]);
    return part === requestParts[index];
  });
}

function pathHasKnownRoute(path: string, routes: RegisteredRoute[]): boolean {
  return routes.some((route) => route.path === "/*" || routeMatches(route.path, path));
}

function routeSpecificity(routePath: string): number {
  if (routePath.includes(":") || routePath.includes("*")) return routePath.split("/").some((part) => part.startsWith(":")) ? 2 : 1;
  return 3;
}

function allowedMethods(path: string, routes: RegisteredRoute[]): string {
  if (path === "/assets" || path.startsWith("/assets/")) return "GET, HEAD";
  let best = -1;
  const methods = new Set<string>();
  for (const route of routes) {
    if (route.method === "OPTIONS" || route.method === "HEAD") continue;
    if (route.path === "/*" || !routeMatches(route.path, path)) continue;
    const specificity = routeSpecificity(route.path);
    if (specificity > best) {
      best = specificity;
      methods.clear();
    }
    if (specificity === best) methods.add(route.method);
  }
  return methods.size ? [...methods].join(", ") : "GET";
}

function appendVaryOrigin(headers: Headers): void {
  const vary = headers.get("vary");
  if (!vary) {
    headers.set("vary", "Origin");
    return;
  }
  if (!vary.split(",").some((part) => part.trim() === "Origin")) headers.set("vary", `${vary}, Origin`);
}

function applySimpleCors(headers: Headers, origin: string | null, origins: string[]): void {
  if (origin && origins.includes(origin)) {
    headers.set("access-control-allow-credentials", "true");
    headers.set("access-control-allow-origin", origin);
  }
  appendVaryOrigin(headers);
}

function methodNotAllowed(request: Request, origins: string[], routes: RegisteredRoute[]): Response {
  const headers = new Headers({
    "content-type": "application/json",
    allow: allowedMethods(new URL(request.url).pathname, routes),
  });
  applySimpleCors(headers, request.headers.get("origin"), origins);
  return new Response(JSON.stringify(errorBody("Method Not Allowed")), { status: 405, headers });
}

function corsPreflight(request: Request, origins: string[]): Response | null {
  const origin = request.headers.get("origin");
  const requestedMethod = request.headers.get("access-control-request-method");
  if (request.method !== "OPTIONS" || !origin || !requestedMethod) return null;
  const headers = new Headers({
    vary: "Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
  });
  const allowedOrigin = origins.includes(origin);
  const allowedMethod = CORS_METHODS.split(", ").includes(requestedMethod);
  if (!allowedOrigin || !allowedMethod) {
    return new Response(null, { status: 403, headers });
  }
  headers.set("access-control-allow-origin", origin);
  headers.set("access-control-allow-credentials", "true");
  headers.set("access-control-allow-methods", CORS_METHODS);
  headers.set("access-control-max-age", "600");
  const requestedHeaders = request.headers.get("access-control-request-headers");
  if (requestedHeaders) headers.set("access-control-allow-headers", requestedHeaders);
  return new Response(null, { status: 204, headers });
}

const requestStarts = new WeakMap<Request, number>();
const reportedRequests = new WeakSet<Request>();

export function createApp(options: { skipSchemaCheck?: boolean } = {}) {
  const settings = getSettings();
  if (!options.skipSchemaCheck) {
    validatePreview(settings);
    validateWebhooks(settings);
    checkSchemaCurrent(getDb());
  }

  let registeredRoutes: RegisteredRoute[] = [];

  const app = new Elysia()
    .onError(async ({ error, code, set, request, route }) => {
      const fail = (status: number, detail: unknown, extra?: Record<string, string>) => {
        set.status = status;
        const headers = new Headers({ "content-type": "application/json", ...extra });
        applySimpleCors(headers, request.headers.get("origin"), settings.corsOrigins);
        return new Response(JSON.stringify(errorBody(detail)), { status, headers });
      };
      if (error instanceof ApiError) {
        return fail(error.status, error.detail, error.headers);
      }
      if (code === "VALIDATION" && error instanceof ValidationError) {
        return fail(422, fastapiValidationDetail(error));
      }
      if (code === "PARSE") {
        const message = error instanceof Error && error.message ? `JSON decode error: ${error.message}` : "JSON decode error";
        return fail(422, [{ msg: message }]);
      }
      if (code === "NOT_FOUND") {
        if (pathHasKnownRoute(new URL(request.url).pathname, registeredRoutes)) return methodNotAllowed(request, settings.corsOrigins, registeredRoutes);
        return fail(404, "Not found");
      }
      const name = route || new URL(request.url).pathname;
      console.error(`Unhandled error in ${request.method} ${name}`, error);
      reportRequestError(request, name, { error });
      reportedRequests.add(request);
      return fail(500, "Internal Server Error");
    })
    .mapResponse(({ response, set }) => {
      if (response instanceof Response) {
        const type = response.headers.get("content-type") ?? "";
        if (!/^application\/json\s*;/i.test(type)) return;
        const headers = new Headers(response.headers);
        headers.set("content-type", "application/json");
        return new Response(response.body, { status: response.status, headers });
      }
      if (response !== null && typeof response === "object") {
        const headers = new Headers();
        for (const [key, value] of Object.entries(set.headers)) {
          if (value != null && key.toLowerCase() !== "set-cookie") headers.set(key, String(value));
        }
        headers.set("content-type", "application/json");
        return new Response(JSON.stringify(response), { status: Number(set.status ?? 200), headers });
      }
    })
    .onAfterHandle(async ({ request, response, set }) => {
      if (!response) return;
      let current = response;
      const origin = request.headers.get("origin");
      const finish = (value: typeof current) => {
        const headers = new Headers();
        let status = Number(set.status ?? 200);
        let body: BodyInit | null = null;
        if (value instanceof Response) {
          value.headers.forEach((header, key) => headers.set(key, header));
          status = value.status;
          body = value.body;
        } else {
          for (const [key, header] of Object.entries(set.headers)) {
            if (header != null && key.toLowerCase() !== "set-cookie") headers.set(key, String(header));
          }
          if (typeof value === "string") body = value;
          else {
            body = JSON.stringify(value);
            if (!headers.get("content-type")) headers.set("content-type", "application/json");
          }
        }
        applySimpleCors(headers, origin, settings.corsOrigins);
        return new Response(body, { status, headers });
      };
      if (current instanceof Response) {
        const ranged = await rangedFileResponse(request, current);
        if (ranged) return finish(ranged);
      }
      const accept = request.headers.get("accept-encoding") ?? "";
      if (!accept.includes("gzip")) return finish(current);
      if (set.headers["content-encoding"] || (current instanceof Response && current.headers.get("content-encoding"))) return finish(current);
      const type = String(set.headers["content-type"] ?? (current instanceof Response ? current.headers.get("content-type") : "application/json") ?? "");
      if (type.includes("text/event-stream") || type.includes("zip") || type.includes("image/") || type.includes("audio/") || type.includes("video/") || type.includes("javascript") || type.includes("text/css") || type.includes("font/")) {
        return finish(current);
      }
      let body: string | null = null;
      const headers = new Headers(current instanceof Response ? current.headers : undefined);
      if (typeof current === "string") body = current;
      else if (current instanceof Response) body = await current.clone().text();
      else body = JSON.stringify(current);
      if (body == null || Buffer.byteLength(body) < 512) return finish(current);
      const gz = gzipSync(body);
      for (const [key, value] of Object.entries(set.headers)) {
        if (value != null && key.toLowerCase() !== "set-cookie") headers.set(key, String(value));
      }
      headers.set("content-encoding", "gzip");
      headers.set("content-type", type || "application/json");
      const vary = headers.get("vary");
      headers.set("vary", vary && !vary.includes("Accept-Encoding") ? `${vary}, Accept-Encoding` : vary || "Accept-Encoding");
      return finish(new Response(gz, { status: current instanceof Response ? current.status : Number(set.status ?? 200), headers }));
    })
    .onAfterResponse(({ request, route, responseValue, set }) => {
      const path = new URL(request.url).pathname;
      const name = route || path;
      const status = responseValue instanceof Response ? responseValue.status : Number(set.status ?? 200);
      recordResponse(path, status);
      if (status >= 500 && !reportedRequests.has(request)) reportRequestError(request, name, { status });
      const duration = performance.now() - (requestStarts.get(request) ?? Infinity);
      // An event stream stays open for as long as the page.
      if (duration >= settings.slowRequestMs && path !== "/api/v1/events") {
        console.warn(`WARNING slow_request method=${request.method} route=${name} status=${status} duration_ms=${duration.toFixed(1)}`);
      }
    })
    .onRequest(async ({ request, set }) => {
      requestStarts.set(request, performance.now());
      const host = (request.headers.get("host") ?? "").split(":")[0]?.toLowerCase();
      if (host === "przppz.club") {
        const url = new URL(request.url);
        set.status = 301;
        set.headers.location = `https://www.przppz.club${url.pathname}${url.search}`;
        return "redirect";
      }
      const preflight = corsPreflight(request, settings.corsOrigins);
      if (preflight) return preflight;
      if (request.method === "OPTIONS") return methodNotAllowed(request, settings.corsOrigins, registeredRoutes);
      const origin = request.headers.get("origin");
      if (origin && settings.corsOrigins.includes(origin)) {
        set.headers["access-control-allow-credentials"] = "true";
        set.headers["access-control-allow-origin"] = origin;
      }
    })
    .use(createMetaRoutes())
    .use(createAuthRoutes())
    .use(createBootstrapRoutes())
    .use(createEventsRoutes())
    .use(createAssetsRoutes())
    .use(createSongPoolRoutes())
    .use(createDrawRoutes())
    .use(createBanlistRoutes())
    .use(createGuessGameRoutes())
    .use(createArchiveRoutes())
    .use(createSubmissionRoutes())
    .use(createSwapRoutes())
    .use(createPreviewRoutes())
    .use(createWebhookRoutes())
    .use(createAdminRoutes())
    .use(createFrontendRoutes());

  registeredRoutes = app.routes.map((route) => ({ method: String(route.method), path: String(route.path) }));
  return app;
}
