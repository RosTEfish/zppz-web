import type { Server } from "bun";
import { Elysia, t, ValidationError } from "elysia";
import { requireCurrentSessionBeforeValidation, requireRolesBeforeValidation } from "./authGuard.ts";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import { getSettings, repoRoot, validatePreview, validateWebhooks } from "../core/config.ts";
import { ApiError, errorBody, validationError } from "../core/errors.ts";
import { clientIpBudgetApplies, resolveClientIp } from "../core/clientIp.ts";
import { hashPassword, verifyAndUpdatePassword, verifyPassword } from "../core/password.ts";
import {
  ensureRoles,
  issueSession,
  loadUserByCode,
  loadUserWithRoles,
  optionalUser,
  requireCurrentSession,
  requireUser,
  revokeRequestSession,
  setUserRoles,
} from "../core/session.ts";
import { setSessionCookie } from "./cookies.ts";
import { jsonDecodeError } from "./jsonOffset.ts";
import { formatNaiveJson, utcNowSqlite } from "../core/time.ts";
import {
  hasRole,
  isOwner,
  publicUserPayload,
  USER_IDENTITIES,
  userPayload,
  type UserRow,
} from "../core/roles.ts";
import { checkSchemaCurrent } from "../db/migrate.ts";
import { getDb, transaction } from "../db/client.ts";
import {
  clearLoginFailures,
  clearPasswordChangeFailures,
  loginRetryAfter,
  passwordChangeRetryAfter,
  recordLoginFailure,
  recordPasswordChangeFailure,
  recordRegistration,
  registrationRetryAfter,
} from "../modules/auth/rateLimit.ts";
import { recordResponse } from "../modules/observability/contestSignals.ts";
import { reportRequestError } from "../modules/observability/errorTracking.ts";
import { assertSongPoolComplete, getDrawResults } from "../modules/draw/service.ts";
import { can, getPhaseStatus, registrationWindowClosed } from "../modules/events/phasePolicy.ts";
import { recordSources } from "../modules/realtime/outbox.ts";
import { remainingRoutes } from "./remainingRoutes.ts";
import { moreRoutes } from "./moreRoutes.ts";
import { fastapiValidationDetail } from "./validation.ts";
import { openApiCatalogText } from "../openapi/document.ts";
import { currentEventId, eventRead, phaseSchedule, serializeSong } from "./helpers.ts";
import { gzipSync } from "node:zlib";
import { fileStatHeaders, rangedFileResponse } from "../modules/storage/downloads.ts";

const FRONTEND_HTML_CACHE_CONTROL = "public, max-age=0, s-maxage=60, stale-while-revalidate=300";
const TEXT_RESOURCE_CACHE_CONTROL = "public, max-age=300";
const PUBLIC_API_CACHE_CONTROL = "public, max-age=30, s-maxage=30, stale-while-revalidate=60";
const ANONYMOUS_BOOTSTRAP_CACHE_CONTROL = "public, max-age=0, s-maxage=30, stale-while-revalidate=60";
const ROBOTS_TXT_FALLBACK = "User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /admin/\n";
const LLMS_TXT_FALLBACK =
  "# www.przppz.club\n\nZPPZ Arena is an event platform for music chart submissions, draws, and interaction.\n";
const rawJsonBodies = new WeakMap<Request, string>();

function clientContext(request: Request, server: Server<unknown> | null): { ip: string; enforceIp: boolean } {
  const settings = getSettings();
  const peer = server?.requestIP(request)?.address ?? null;
  const ip = resolveClientIp(peer, request.headers.get("x-forwarded-for"), request.headers.get("x-real-ip"), settings.trustedProxies);
  return { ip, enforceIp: clientIpBudgetApplies(ip, settings.trustedProxies) };
}

function rejectLimited(retryAfter: number | null): void {
  if (retryAfter == null) return;
  throw new ApiError(429, "尝试次数过多，请稍后再试", { "Retry-After": String(retryAfter) });
}

function requireRoles(user: UserRow, roles: string[]): void {
  if (isOwner(user) && roles.some((role) => role === "admin" || role === "pool_editor")) return;
  if (roles.some((role) => hasRole(user, role))) return;
  throw new ApiError(403, "没有权限执行此操作");
}

function listBackgrounds() {
  const dir = resolve(getSettings().assetsDir, "backgrounds");
  if (!existsSync(dir)) return [];
  return [...new Bun.Glob("*").scanSync({ cwd: dir })]
    .filter((name) => [".png", ".jpg", ".jpeg", ".webp", ".gif"].includes(extname(name).toLowerCase()))
    .sort()
    .map((file_name) => ({ file_name, url: `/api/v1/assets/backgrounds/${file_name}` }));
}

function latestFile(folder: string, suffixes: Set<string>): string | null {
  const dir = resolve(getSettings().assetsDir, folder);
  if (!existsSync(dir)) return null;
  const files = [...new Bun.Glob("*").scanSync({ cwd: dir })]
    .map((name) => resolve(dir, name))
    .filter((path) => statSync(path).isFile() && suffixes.has(extname(path).toLowerCase()))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  return files[0] ?? null;
}

function frontendDist(): string {
  return resolve(repoRoot(), "frontend/dist");
}

function contentTypeFor(path: string): string {
  switch (extname(path).toLowerCase()) {
    case ".js":
    case ".mjs":
      return "text/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".html":
    case ".htm":
      return "text/html; charset=utf-8";
    case ".json":
      return "application/json";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    case ".ico":
      return "image/vnd.microsoft.icon";
    case ".woff":
      return "font/woff";
    case ".woff2":
      return "font/woff2";
    case ".txt":
      return "text/plain; charset=utf-8";
    case ".webmanifest":
      return "application/manifest+json";
    case ".wasm":
      return "application/wasm";
    case ".pdf":
      return "application/pdf";
    default:
      return "application/octet-stream";
  }
}

function fileResponse(path: string, headers: Record<string, string>, mediaType?: string): Response {
  const bytes = readFileSync(path);
  return new Response(bytes, { headers: { ...fileStatHeaders(path), "content-type": mediaType ?? contentTypeFor(path), ...headers } });
}

const CORS_METHODS = "DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT, QUERY";
let registeredRoutes: Array<{ method: string; path: string }> = [];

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

function pathHasKnownRoute(path: string): boolean {
  return registeredRoutes.some((route) => route.path === "/*" || routeMatches(route.path, path));
}

function allowedMethods(path: string): string {
  if (path === "/assets" || path.startsWith("/assets/")) return "GET, HEAD";
  for (const route of registeredRoutes) {
    if (route.method === "OPTIONS" || route.method === "HEAD") continue;
    if (route.path === "/*" || routeMatches(route.path, path)) return route.method;
  }
  return "GET";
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
  if (origin) {
    headers.set("access-control-allow-credentials", "true");
    if (origins.includes(origin)) headers.set("access-control-allow-origin", origin);
  }
  appendVaryOrigin(headers);
}

function methodNotAllowed(request: Request, origins: string[]): Response {
  const headers = new Headers({
    "content-type": "application/json",
    allow: allowedMethods(new URL(request.url).pathname),
  });
  applySimpleCors(headers, request.headers.get("origin"), origins);
  return new Response(JSON.stringify(errorBody("Method Not Allowed")), { status: 405, headers });
}

function corsPreflight(request: Request, origins: string[]): Response | null {
  const origin = request.headers.get("origin");
  const requestedMethod = request.headers.get("access-control-request-method");
  if (request.method !== "OPTIONS" || !origin || !requestedMethod) return null;
  const headers: Record<string, string> = {
    "access-control-allow-methods": CORS_METHODS,
    "access-control-max-age": "600",
    "access-control-allow-credentials": "true",
    "content-type": "text/plain; charset=utf-8",
    vary: "Origin, Access-Control-Request-Method, Access-Control-Request-Headers, Access-Control-Request-Private-Network",
  };
  const requestedHeaders = request.headers.get("access-control-request-headers");
  if (requestedHeaders) headers["access-control-allow-headers"] = requestedHeaders;
  if (origins.includes(origin)) headers["access-control-allow-origin"] = origin;
  if (origins.includes(origin) && CORS_METHODS.split(", ").includes(requestedMethod)) {
    return new Response("OK", { status: 200, headers });
  }
  const failures = [];
  if (!origins.includes(origin)) failures.push("origin");
  if (!CORS_METHODS.split(", ").includes(requestedMethod)) failures.push("method");
  return new Response(`Disallowed CORS ${failures.join(", ")}`, { status: 400, headers });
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
        return fail(422, fastapiValidationDetail(error, request));
      }
      if (code === "PARSE") {
        const raw = rawJsonBodies.get(request) ?? "";
        const decoded = jsonDecodeError(raw);
        return fail(422, [{ type: "json_invalid", loc: ["body", decoded.pos], msg: "JSON decode error", input: {}, ctx: { error: decoded.message } }]);
      }
      if (code === "NOT_FOUND") {
        if (pathHasKnownRoute(new URL(request.url).pathname)) return methodNotAllowed(request, settings.corsOrigins);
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
      const gz = gzipSync(body, { level: 5 });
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
      const contentType = request.headers.get("content-type") ?? "";
      if (contentType.includes("application/json")) {
        try {
          rawJsonBodies.set(request, await request.clone().text());
        } catch {
          rawJsonBodies.set(request, "");
        }
      }
      const host = (request.headers.get("host") ?? "").split(":")[0]?.toLowerCase();
      if (host === "przppz.club") {
        const url = new URL(request.url);
        set.status = 301;
        set.headers.location = `https://www.przppz.club${url.pathname}${url.search}`;
        return "redirect";
      }
      const preflight = corsPreflight(request, settings.corsOrigins);
      if (preflight) return preflight;
      if (request.method === "OPTIONS") return methodNotAllowed(request, settings.corsOrigins);
      if (request.method === "HEAD" && !new URL(request.url).pathname.startsWith("/assets/")) {
        return methodNotAllowed(request, settings.corsOrigins);
      }
      const origin = request.headers.get("origin");
      if (origin) {
        set.headers["access-control-allow-credentials"] = "true";
        if (settings.corsOrigins.includes(origin)) set.headers["access-control-allow-origin"] = origin;
      }
    })
    .get("/health", () => ({ status: "ok" }))
    .get("/api/v1/openapi.json", async () => new Response(await openApiCatalogText(), { headers: { "content-type": "application/json" } }))
    .post("/api/v1/auth/register", async ({ request, server, set, body, cookie }) => {
      const db = getDb();
      const { ip, enforceIp } = clientContext(request, server);
      if (enforceIp) {
        rejectLimited(registrationRetryAfter(ip));
        recordRegistration(ip);
      }
      const userCode = body.user_code.trim();
      const qqId = body.qq_id.trim();
      const password = body.password;
      const identity = typeof body.identity === "string" ? body.identity : "audience";
      if (!USER_IDENTITIES.has(identity)) throw new ApiError(400, "身份只能是 participant、audience 或 guest");
      if (loadUserByCode(db, userCode)) throw new ApiError(409, "这个参赛 ID 已被注册");
      const passwordHash = await hashPassword(password);
      const { fresh, session } = transaction(db, () => {
        if (loadUserByCode(db, userCode)) throw new ApiError(409, "这个参赛 ID 已被注册");
        const roles = ensureRoles(db);
        const finalIdentity = registrationWindowClosed(db) ? "guest" : identity;
        const now = utcNowSqlite();
        db.query(
          "INSERT INTO users (user_code, qq_id, password_hash, identity, display_name, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)",
        ).run(userCode, qqId, passwordHash, finalIdentity, userCode, now, now);
        const user = loadUserByCode(db, userCode)!;
        setUserRoles(db, user.id, [roles[finalIdentity]!.id]);
        const fresh = loadUserWithRoles(db, user.id)!;
        return { fresh, session: issueSession(db, fresh) };
      });
      set.status = 201;
      setSessionCookie(cookie, session.token);
      return { user: userPayload(fresh) };
    }, {
      body: t.Object({
        user_code: t.String({ minLength: 2, maxLength: 64 }),
        qq_id: t.String({ minLength: 1, maxLength: 32 }),
        password: t.String({ minLength: 6, maxLength: 128 }),
        identity: t.Optional(t.String()),
      }),
    })
    .post("/api/v1/auth/login", async ({ request, server, body, cookie }) => {
      const db = getDb();
      const { ip, enforceIp } = clientContext(request, server);
      const userCode = body.user_code;
      const password = body.password;
      rejectLimited(loginRetryAfter(ip, userCode, enforceIp));
      const user = loadUserByCode(db, userCode);
      const verified = user ? await verifyAndUpdatePassword(password, user.password_hash) : { ok: false, updatedHash: null };
      if (!user || !verified.ok) {
        recordLoginFailure(ip, userCode, enforceIp);
        throw new ApiError(401, "账号或密码不正确");
      }
      if (!user.is_active) throw new ApiError(403, "账号已停用");
      clearLoginFailures(ip, userCode);
      const session = transaction(db, () => {
        if (verified.updatedHash) {
          db.query("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?").run(verified.updatedHash, utcNowSqlite(), user.id);
        }
        return issueSession(db, user);
      });
      setSessionCookie(cookie, session.token);
      return { user: userPayload(loadUserWithRoles(db, user.id)!) };
    }, { body: t.Object({ user_code: t.String(), password: t.String() }) })
    .post("/api/v1/auth/logout", ({ request, cookie }) => {
      const db = getDb();
      revokeRequestSession(db, request);
      setSessionCookie(cookie, null);
      return { message: "已退出登录" };
    })
    .get("/api/v1/auth/me", ({ request }) => {
      const user = requireUser(getDb(), request);
      return { user: userPayload(user) };
    })
    .put("/api/v1/auth/me", async ({ request, body }) => {
      const db = getDb();
      const user = requireUser(db, request);
      const displayName = body.display_name.trim();
      if (!displayName) throw validationError(["显示名不能为空"]);
      if (displayName.length > 100) throw validationError(["显示名不能超过 100 个字符"]);
      const identity = body.identity;
      if (!USER_IDENTITIES.has(identity)) throw validationError(["identity is invalid"]);
      if (identity !== user.identity && getPhaseStatus(db).active_phase !== "registration") {
        throw new ApiError(409, "仅报名阶段可以修改参赛身份");
      }
      transaction(db, () => {
        const roles = ensureRoles(db);
        db.query("UPDATE users SET display_name = ?, identity = ?, updated_at = ? WHERE id = ?").run(displayName, identity, utcNowSqlite(), user.id);
        const preserved = user.roles.filter((role) => !USER_IDENTITIES.has(role.name)).map((role) => role.id);
        setUserRoles(db, user.id, [...preserved, roles[identity]!.id]);
      });
      return { user: userPayload(loadUserWithRoles(db, user.id)!) };
    }, {
      // FastAPI resolves auth dependencies before validating the body.
      transform: ({ request }) => {
        requireUser(getDb(), request);
      },
      body: t.Object({ display_name: t.String(), identity: t.String() }),
    })
    .post("/api/v1/auth/change-password", async ({ request, server, body }) => {
      const db = getDb();
      const current = requireCurrentSession(db, request);
      const { ip, enforceIp } = clientContext(request, server);
      rejectLimited(passwordChangeRetryAfter(ip, current.user.user_code, enforceIp));
      const oldPassword = body.old_password;
      const newPassword = body.new_password;
      if (!(await verifyPassword(oldPassword, current.user.password_hash))) {
        recordPasswordChangeFailure(ip, current.user.user_code, enforceIp);
        throw new ApiError(400, "旧密码不正确");
      }
      clearPasswordChangeFailures(ip, current.user.user_code);
      const passwordHash = await hashPassword(newPassword);
      transaction(db, () => {
        db.query("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?").run(passwordHash, utcNowSqlite(), current.user.id);
        db.query("DELETE FROM user_sessions WHERE user_id = ? AND id != ?").run(current.user.id, current.session.id);
      });
      return { message: "密码已更新" };
    }, { ...requireCurrentSessionBeforeValidation(), body: t.Object({ old_password: t.String(), new_password: t.String({ minLength: 6, maxLength: 128 }) }) })
    .get("/api/v1/bootstrap", ({ request, set }) => {
      const db = getDb();
      const user = optionalUser(db, request);
      set.headers.vary = "Cookie";
      set.headers["cache-control"] = user ? "private, no-store" : ANONYMOUS_BOOTSTRAP_CACHE_CONTROL;
      const eventId = currentEventId(db);
      const status = getPhaseStatus(db);
      const publicOnly = !can(status, "normal_submission_public");
      const available = publicOnly
        ? db.query("SELECT id FROM guess_charts WHERE event_id = ? AND source_submission_type IN ('admin','j','exhibition') LIMIT 1").get(eventId)
        : db.query("SELECT id FROM guess_charts WHERE event_id = ? LIMIT 1").get(eventId);
      return {
        event: eventRead(db, eventId),
        user: user ? userPayload(user) : null,
        phases: phaseSchedule(db),
        guess_availability: { available: Boolean(available) },
        backgrounds: listBackgrounds(),
      };
    })
    .get("/api/v1/guess-game/availability", ({ set }) => {
      set.headers["cache-control"] = PUBLIC_API_CACHE_CONTROL;
      const db = getDb();
      const eventId = currentEventId(db);
      const status = getPhaseStatus(db);
      const publicOnly = !can(status, "normal_submission_public");
      const available = publicOnly
        ? db.query("SELECT id FROM guess_charts WHERE event_id = ? AND source_submission_type IN ('admin','j','exhibition') LIMIT 1").get(eventId)
        : db.query("SELECT id FROM guess_charts WHERE event_id = ? LIMIT 1").get(eventId);
      return { available: Boolean(available) };
    })
    .get("/api/v1/events/current", ({ set }) => {
      set.headers["cache-control"] = PUBLIC_API_CACHE_CONTROL;
      const db = getDb();
      return eventRead(db, currentEventId(db));
    })
    .get("/api/v1/event/phases", ({ set }) => {
      set.headers["cache-control"] = PUBLIC_API_CACHE_CONTROL;
      return phaseSchedule(getDb());
    })
    .put("/api/v1/admin/events/current", async ({ request, body }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin"]);
      const eventId = currentEventId(db);
      transaction(db, () => {
        if (can(getPhaseStatus(db), "submission")) {
          assertSongPoolComplete(db, eventId, { participant: body.participant_song_limit, audience: body.audience_song_limit });
        }
        db.query("UPDATE events SET name = ?, updated_at = ? WHERE id = ?").run(body.name, utcNowSqlite(), eventId);
        db.query(
          `UPDATE event_settings SET participant_song_limit=?, audience_song_limit=?, draw_songs_per_participant=?, true_love_vote_limit_below_14=?, true_love_vote_limit_at_least_14=?, funny_vote_limit=?, announcement_text=?, updated_at=? WHERE event_id=?`,
        ).run(
          Number(body.participant_song_limit),
          Number(body.audience_song_limit),
          Number(body.draw_songs_per_participant),
          Number(body.true_love_vote_limit_below_14),
          Number(body.true_love_vote_limit_at_least_14),
          Number(body.funny_vote_limit),
          String(body.announcement_text ?? ""),
          utcNowSqlite(),
          eventId,
        );
        recordSources(db, "contest.updated", ["Event", "EventSetting"]);
      });
      return eventRead(db, eventId);
    }, {
      ...requireRolesBeforeValidation("admin"),
      body: t.Object({
        name: t.String({ minLength: 1, maxLength: 200 }),
        participant_song_limit: t.Integer({ minimum: 0, maximum: 50 }),
        audience_song_limit: t.Integer({ minimum: 0, maximum: 50 }),
        draw_songs_per_participant: t.Integer({ minimum: 1, maximum: 10 }),
        true_love_vote_limit_below_14: t.Integer({ minimum: 0, maximum: 50 }),
        true_love_vote_limit_at_least_14: t.Integer({ minimum: 0, maximum: 50 }),
        funny_vote_limit: t.Integer({ minimum: 0, maximum: 50 }),
        announcement_text: t.Optional(t.String()),
      }),
    })
    .get("/api/v1/assets/rule", () => {
      const file = latestFile("rules", new Set([".pdf"]));
      return { available: Boolean(file), file_name: file ? file.split("/").at(-1) : "", url: file ? "/api/v1/assets/rule/download" : "" };
    })
    .get("/api/v1/assets/backgrounds", () => listBackgrounds())
    .get("/api/v1/admin/stats", ({ request }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
      const eventId = currentEventId(db);
      const count = (sql: string, ...params: Array<string | number>) => (db.query(sql).get(...params) as { n: number }).n;
      return {
        users: count("SELECT COUNT(*) AS n FROM users"),
        songs: count("SELECT COUNT(*) AS n FROM songs WHERE event_id = ?", eventId),
        assignments: count("SELECT COUNT(*) AS n FROM draw_assignments WHERE event_id = ?", eventId),
        submissions: count("SELECT COUNT(*) AS n FROM submissions WHERE event_id = ?", eventId),
        guess_charts: count("SELECT COUNT(*) AS n FROM guess_charts WHERE event_id = ?", eventId),
      };
    })
    .get("/api/v1/admin/users", ({ request }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin"]);
      const users = db.query("SELECT id FROM users ORDER BY created_at DESC").all() as Array<{ id: number }>;
      return users.map((row) => userPayload(loadUserWithRoles(db, row.id)!));
    })
    .get("/api/v1/song-pool/me", ({ request }) => {
      const db = getDb();
      const user = requireUser(db, request);
      const eventId = currentEventId(db);
      const songs = db
        .query("SELECT * FROM songs WHERE event_id = ? AND submitted_by_id = ? ORDER BY created_at DESC")
        .all(eventId, user.id) as Array<Record<string, unknown>>;
      return songs.map((song) => serializeSong(db, song));
    })
    .get("/api/v1/draw/results", ({ request }) => {
      const db = getDb();
      const user = requireUser(db, request);
      return getDrawResults(db, user.id).map((row) => {
        const song = db.query("SELECT * FROM songs WHERE id = ?").get(row.song_id as number) as Record<string, unknown>;
        return {
          id: row.id,
          assigned_to: publicUserPayload(user),
          song: serializeSong(db, song),
          status: row.status,
          draw_kind: row.draw_kind,
          replaces_assignment_id: row.replaces_assignment_id,
          created_at: formatNaiveJson(String(row.created_at)),
        };
      });
    })
    .get("/", () => {
      const index = resolve(frontendDist(), "index.html");
      if (existsSync(index)) return fileResponse(index, { "cache-control": FRONTEND_HTML_CACHE_CONTROL }, "text/html; charset=utf-8");
      return { message: "Frontend build not found. Run `cd frontend && bun run build`." };
    })
    .get("/robots.txt", () => {
      const file = resolve(frontendDist(), "robots.txt");
      if (existsSync(file)) return fileResponse(file, { "cache-control": TEXT_RESOURCE_CACHE_CONTROL }, "text/plain; charset=utf-8");
      return new Response(ROBOTS_TXT_FALLBACK, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": TEXT_RESOURCE_CACHE_CONTROL } });
    })
    .get("/llms.txt", () => {
      const file = resolve(frontendDist(), "llms.txt");
      if (existsSync(file)) return fileResponse(file, { "cache-control": TEXT_RESOURCE_CACHE_CONTROL }, "text/plain; charset=utf-8");
      return new Response(LLMS_TXT_FALLBACK, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": TEXT_RESOURCE_CACHE_CONTROL } });
    })
    .get("/assets/*", ({ params, set }) => {
      const root = resolve(frontendDist(), "assets");
      const rel = String((params as { "*": string })["*"] ?? "");
      const file = resolve(root, rel);
      if (!file.startsWith(`${root}${sep}`) || !existsSync(file) || !statSync(file).isFile()) {
        set.status = 404;
        return errorBody("Not Found");
      }
      const headers: Record<string, string> = { "cache-control": "public, max-age=31536000, immutable" };
      if ([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".pdf", ".zip", ".7z", ".rar"].includes(extname(file).toLowerCase())) {
        headers["content-encoding"] = "identity";
      }
      return fileResponse(file, headers);
    })
    .use(remainingRoutes)
    .use(moreRoutes)
    .get("/*", ({ path, set }) => {
      if (path.startsWith("/api/")) {
        set.status = 200;
        return errorBody("Not found");
      }
      const index = resolve(frontendDist(), "index.html");
      if (existsSync(index)) return fileResponse(index, { "cache-control": FRONTEND_HTML_CACHE_CONTROL }, "text/html; charset=utf-8");
      return { message: "Frontend build not found. Run `cd frontend && bun run build`." };
    });

  registeredRoutes = app.routes.map((route) => ({ method: String(route.method), path: String(route.path) }));
  return app;
}
