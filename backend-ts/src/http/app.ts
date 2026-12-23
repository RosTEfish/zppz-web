import { Elysia } from "elysia";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, resolve } from "node:path";
import { getSettings, repoRoot, validatePreview, validateWebhooks } from "../core/config.ts";
import { ApiError, errorBody, missingField, validationError } from "../core/errors.ts";
import { clientIpBudgetApplies, resolveClientIp } from "../core/clientIp.ts";
import { hashPassword, verifyAndUpdatePassword, verifyPassword } from "../core/password.ts";
import {
  cookieHeader,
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
import { formatNaiveJson, utcNowSqlite } from "../core/time.ts";
import {
  hasAdminAccess,
  hasRole,
  isOwner,
  publicUserPayload,
  SONG_POOL_IDENTITIES,
  USER_IDENTITIES,
  userPayload,
  type UserRow,
} from "../core/roles.ts";
import { checkSchemaCurrent } from "../db/migrate.ts";
import { getDb } from "../db/client.ts";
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
import { can, getPhaseStatus, registrationWindowClosed } from "../modules/events/phasePolicy.ts";
import { recordDomainEvent } from "../modules/realtime/outbox.ts";
import { handleRemaining } from "./remaining.ts";
import { phaseSchedule } from "./helpers.ts";
import { gzipSync } from "node:zlib";

const FRONTEND_HTML_CACHE_CONTROL = "public, max-age=0, s-maxage=60, stale-while-revalidate=300";
const TEXT_RESOURCE_CACHE_CONTROL = "public, max-age=300";
const PUBLIC_API_CACHE_CONTROL = "public, max-age=30, s-maxage=30, stale-while-revalidate=60";
const ANONYMOUS_BOOTSTRAP_CACHE_CONTROL = "public, max-age=0, s-maxage=30, stale-while-revalidate=60";
const ROBOTS_TXT_FALLBACK = "User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /admin/\n";
const LLMS_TXT_FALLBACK =
  "# www.przppz.club\n\nZPPZ Arena is an event platform for music chart submissions, draws, and interaction.\n";

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function clientContext(request: Request): { ip: string; enforceIp: boolean } {
  const settings = getSettings();
  const peer = request.headers.get("x-zppz-peer") || "127.0.0.1";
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

async function readJson(request: Request): Promise<Record<string, unknown>> {
  try {
    const body = await request.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("invalid");
    return body as Record<string, unknown>;
  } catch {
    throw validationError(["JSON decode error"]);
  }
}

function requireString(body: Record<string, unknown>, key: string, min = 0, max = 10_000): string {
  const value = body[key];
  if (value === undefined) throw validationError([missingField(key, body)]);
  if (typeof value !== "string") throw validationError([`${key}: Input should be a valid string`]);
  if (value.length < min) throw validationError([`${key}: String should have at least ${min} character${min === 1 ? "" : "s"}`]);
  if (value.length > max) throw validationError([`${key}: String should have at most ${max} character${max === 1 ? "" : "s"}`]);
  return value;
}

function eventRead(db: ReturnType<typeof getDb>, eventId: number) {
  const event = db.query("SELECT * FROM events WHERE id = ?").get(eventId) as Record<string, unknown>;
  const settings = db.query("SELECT * FROM event_settings WHERE event_id = ?").get(eventId) as Record<string, unknown>;
  return {
    id: event.id,
    name: event.name,
    slug: event.slug,
    is_current: Boolean(event.is_current),
    settings: {
      participant_song_limit: settings.participant_song_limit,
      audience_song_limit: settings.audience_song_limit,
      draw_songs_per_participant: settings.draw_songs_per_participant,
      true_love_vote_limit_below_14: settings.true_love_vote_limit_below_14,
      true_love_vote_limit_at_least_14: settings.true_love_vote_limit_at_least_14,
      funny_vote_limit: settings.funny_vote_limit,
      announcement_text: settings.announcement_text,
      phase_mode: settings.phase_mode,
      manual_phase: settings.manual_phase,
    },
  };
}

function currentEventId(db: ReturnType<typeof getDb>): number {
  let event = db.query("SELECT id FROM events WHERE is_current = 1").get() as { id: number } | null;
  if (!event) {
    const now = utcNowSqlite();
    db.query("INSERT INTO events (name, slug, is_current, created_at, updated_at) VALUES ('这谱谱这 #5', 'zppz-current', 1, ?, ?)").run(now, now);
    event = db.query("SELECT id FROM events WHERE slug = 'zppz-current'").get() as { id: number };
    db.query(
      `INSERT INTO event_settings (event_id, participant_song_limit, audience_song_limit, draw_songs_per_participant, true_love_vote_limit_below_14, true_love_vote_limit_at_least_14, funny_vote_limit, announcement_text, guess_chart_metadata_version, phase_mode, created_at, updated_at) VALUES (?, 5, 3, 1, 3, 3, 3, '', 1, 'auto', ?, ?)`,
    ).run(event.id, now, now);
  }
  return event.id;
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

function fileResponse(path: string, headers: Record<string, string>, mediaType?: string): Response {
  const bytes = readFileSync(path);
  return new Response(bytes, { headers: { ...(mediaType ? { "content-type": mediaType } : {}), ...headers } });
}

export function createApp(options: { skipSchemaCheck?: boolean } = {}) {
  const settings = getSettings();
  if (!options.skipSchemaCheck) {
    validatePreview(settings);
    validateWebhooks(settings);
    checkSchemaCurrent(getDb());
  }

  const app = new Elysia()
    .onError(({ error, set }) => {
      if (error instanceof ApiError) {
        set.status = error.status;
        if (error.headers) {
          for (const [key, value] of Object.entries(error.headers)) set.headers[key] = value;
        }
        return errorBody(error.detail);
      }
      set.status = 500;
      return errorBody("Internal Server Error");
    })
    .onAfterHandle(async ({ request, response, set }) => {
      if (!response) return;
      const accept = request.headers.get("accept-encoding") ?? "";
      if (!accept.includes("gzip")) return;
      if (set.headers["content-encoding"] || (response instanceof Response && response.headers.get("content-encoding"))) return;
      const type = String(set.headers["content-type"] ?? (response instanceof Response ? response.headers.get("content-type") : "application/json") ?? "");
      if (type.includes("text/event-stream") || type.includes("zip") || type.includes("image/") || type.includes("audio/") || type.includes("video/")) return;
      let body: string | null = null;
      const headers = new Headers(response instanceof Response ? response.headers : undefined);
      if (typeof response === "string") body = response;
      else if (response instanceof Response) body = await response.clone().text();
      else body = JSON.stringify(response);
      if (body == null || Buffer.byteLength(body) < 512) return;
      const gz = gzipSync(body, { level: 5 });
      for (const [key, value] of Object.entries(set.headers)) {
        if (value != null) headers.set(key, String(value));
      }
      headers.set("content-encoding", "gzip");
      headers.set("content-type", type || "application/json");
      const vary = headers.get("vary");
      headers.set("vary", vary && !vary.includes("Accept-Encoding") ? `${vary}, Accept-Encoding` : vary || "Accept-Encoding");
      return new Response(gz, { status: response instanceof Response ? response.status : Number(set.status ?? 200), headers });
    })
    .onRequest(({ request, set }) => {
      const host = (request.headers.get("host") ?? "").split(":")[0]?.toLowerCase();
      if (host === "przppz.club") {
        const url = new URL(request.url);
        set.status = 301;
        set.headers.location = `https://www.przppz.club${url.pathname}${url.search}`;
        return "redirect";
      }
      const origin = request.headers.get("origin");
      if (origin && settings.corsOrigins.includes(origin)) {
        set.headers["access-control-allow-origin"] = origin;
        set.headers["access-control-allow-credentials"] = "true";
        set.headers["access-control-allow-methods"] = "*";
        set.headers["access-control-allow-headers"] = "*";
      }
    })
    .options("/*", () => new Response(null, { status: 204 }))
    .get("/health", () => ({ status: "ok" }))
    .post("/api/v1/auth/register", async ({ request, set }) => {
      const db = getDb();
      const { ip, enforceIp } = clientContext(request);
      if (enforceIp) {
        rejectLimited(registrationRetryAfter(ip));
        recordRegistration(ip);
      }
      const body = await readJson(request);
      const missing = ["user_code", "qq_id", "password"].filter((key) => body[key] === undefined).map((key) => missingField(key, body));
      if (missing.length) throw validationError(missing);
      const userCode = requireString(body, "user_code", 2, 64).trim();
      const qqId = requireString(body, "qq_id", 1, 32).trim();
      const password = requireString(body, "password", 6, 128);
      const identity = typeof body.identity === "string" ? body.identity : "audience";
      if (!USER_IDENTITIES.has(identity)) throw new ApiError(400, "身份只能是 participant、audience 或 guest");
      if (loadUserByCode(db, userCode)) throw new ApiError(409, "这个参赛 ID 已被注册");
      const roles = ensureRoles(db);
      const finalIdentity = registrationWindowClosed(db) ? "guest" : identity;
      const now = utcNowSqlite();
      db.query(
        "INSERT INTO users (user_code, qq_id, password_hash, identity, display_name, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)",
      ).run(userCode, qqId, await hashPassword(password), finalIdentity, userCode, now, now);
      const user = loadUserByCode(db, userCode)!;
      setUserRoles(db, user.id, [roles[finalIdentity]!.id]);
      const fresh = loadUserWithRoles(db, user.id)!;
      const session = issueSession(db, fresh);
      set.status = 201;
      set.headers["set-cookie"] = session.cookie;
      return { user: userPayload(fresh) };
    })
    .post("/api/v1/auth/login", async ({ request, set }) => {
      const db = getDb();
      const { ip, enforceIp } = clientContext(request);
      const body = await readJson(request);
      const userCode = requireString(body, "user_code");
      const password = requireString(body, "password");
      rejectLimited(loginRetryAfter(ip, userCode, enforceIp));
      const user = loadUserByCode(db, userCode);
      const verified = user ? await verifyAndUpdatePassword(password, user.password_hash) : { ok: false, updatedHash: null };
      if (!user || !verified.ok) {
        recordLoginFailure(ip, userCode, enforceIp);
        throw new ApiError(401, "账号或密码不正确");
      }
      if (verified.updatedHash) {
        db.query("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?").run(verified.updatedHash, utcNowSqlite(), user.id);
      }
      if (!user.is_active) throw new ApiError(403, "账号已停用");
      clearLoginFailures(ip, userCode);
      const session = issueSession(db, user);
      set.headers["set-cookie"] = session.cookie;
      return { user: userPayload(loadUserWithRoles(db, user.id)!) };
    })
    .post("/api/v1/auth/logout", ({ request, set }) => {
      const db = getDb();
      revokeRequestSession(db, request);
      set.headers["set-cookie"] = cookieHeader(null);
      return { message: "已退出登录" };
    })
    .get("/api/v1/auth/me", ({ request }) => {
      const user = requireUser(getDb(), request);
      return { user: userPayload(user) };
    })
    .put("/api/v1/auth/me", async ({ request }) => {
      const db = getDb();
      const user = requireUser(db, request);
      const body = await readJson(request);
      const displayName = requireString(body, "display_name").trim();
      if (!displayName) throw validationError(["显示名不能为空"]);
      if (displayName.length > 100) throw validationError(["显示名不能超过 100 个字符"]);
      const identity = requireString(body, "identity");
      if (!USER_IDENTITIES.has(identity)) throw validationError(["identity is invalid"]);
      if (identity !== user.identity && getPhaseStatus(db).active_phase !== "registration") {
        throw new ApiError(409, "仅报名阶段可以修改参赛身份");
      }
      const roles = ensureRoles(db);
      db.query("UPDATE users SET display_name = ?, identity = ?, updated_at = ? WHERE id = ?").run(
        displayName,
        identity,
        utcNowSqlite(),
        user.id,
      );
      const preserved = user.roles.filter((role) => !USER_IDENTITIES.has(role.name)).map((role) => role.id);
      setUserRoles(db, user.id, [...preserved, roles[identity]!.id]);
      return { user: userPayload(loadUserWithRoles(db, user.id)!) };
    })
    .post("/api/v1/auth/change-password", async ({ request }) => {
      const db = getDb();
      const current = requireCurrentSession(db, request);
      const { ip, enforceIp } = clientContext(request);
      rejectLimited(passwordChangeRetryAfter(ip, current.user.user_code, enforceIp));
      const body = await readJson(request);
      const oldPassword = requireString(body, "old_password");
      const newPassword = requireString(body, "new_password", 6, 128);
      if (!(await verifyPassword(oldPassword, current.user.password_hash))) {
        recordPasswordChangeFailure(ip, current.user.user_code, enforceIp);
        throw new ApiError(400, "旧密码不正确");
      }
      clearPasswordChangeFailures(ip, current.user.user_code);
      db.query("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?").run(
        await hashPassword(newPassword),
        utcNowSqlite(),
        current.user.id,
      );
      db.query("DELETE FROM user_sessions WHERE user_id = ? AND id != ?").run(current.user.id, current.session.id);
      return { message: "密码已更新" };
    })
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
    .put("/api/v1/admin/events/current", async ({ request }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin"]);
      const body = await readJson(request);
      const eventId = currentEventId(db);
      db.query("UPDATE events SET name = ?, updated_at = ? WHERE id = ?").run(requireString(body, "name", 1, 200), utcNowSqlite(), eventId);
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
      recordDomainEvent(db, "contest.updated", { event_id: eventId });
      return eventRead(db, eventId);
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
      return songs.map((song) => ({
        id: song.id,
        song_name: song.song_name,
        artist: song.artist,
        song_type: song.song_type,
        remark: song.remark,
        submitted_by: publicUserPayload(user),
        created_at: formatNaiveJson(String(song.created_at)),
      }));
    })
    .get("/api/v1/draw/results", ({ request }) => {
      const db = getDb();
      const user = requireUser(db, request);
      const rows = db
        .query("SELECT * FROM draw_assignments WHERE assigned_to_id = ? AND status = 'active' ORDER BY id")
        .all(user.id) as Array<Record<string, unknown>>;
      return rows.map((row) => {
        const song = db.query("SELECT * FROM songs WHERE id = ?").get(row.song_id as number) as Record<string, unknown>;
        const submitter = loadUserWithRoles(db, song.submitted_by_id as number)!;
        return {
          id: row.id,
          assigned_to: publicUserPayload(user),
          song: {
            id: song.id,
            song_name: song.song_name,
            artist: song.artist,
            song_type: song.song_type,
            remark: song.remark,
            submitted_by: publicUserPayload(submitter),
            created_at: formatNaiveJson(String(song.created_at)),
          },
          status: row.status,
          draw_kind: row.draw_kind,
          replaces_assignment_id: row.replaces_assignment_id,
          created_at: formatNaiveJson(String(row.created_at)),
        };
      });
    })
    .get("/", () => {
      const index = resolve(frontendDist(), "index.html");
      if (existsSync(index)) return fileResponse(index, { "cache-control": FRONTEND_HTML_CACHE_CONTROL }, "text/html");
      return { message: "Frontend build not found. Run `cd frontend && bun run build`." };
    })
    .get("/robots.txt", () => {
      const file = resolve(frontendDist(), "robots.txt");
      if (existsSync(file)) return fileResponse(file, { "cache-control": TEXT_RESOURCE_CACHE_CONTROL }, "text/plain");
      return new Response(ROBOTS_TXT_FALLBACK, { headers: { "content-type": "text/plain", "cache-control": TEXT_RESOURCE_CACHE_CONTROL } });
    })
    .get("/llms.txt", () => {
      const file = resolve(frontendDist(), "llms.txt");
      if (existsSync(file)) return fileResponse(file, { "cache-control": TEXT_RESOURCE_CACHE_CONTROL }, "text/plain");
      return new Response(LLMS_TXT_FALLBACK, { headers: { "content-type": "text/plain", "cache-control": TEXT_RESOURCE_CACHE_CONTROL } });
    })
    .get("/assets/*", ({ params, set }) => {
      const rel = String((params as { "*": string })["*"] ?? "");
      const file = resolve(frontendDist(), "assets", rel);
      if (!file.startsWith(resolve(frontendDist(), "assets")) || !existsSync(file)) {
        set.status = 404;
        return errorBody("Not found");
      }
      const headers: Record<string, string> = { "cache-control": "public, max-age=31536000, immutable" };
      if ([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".pdf", ".zip", ".7z", ".rar"].includes(extname(file).toLowerCase())) {
        headers["content-encoding"] = "identity";
      }
      return fileResponse(file, headers);
    })
    .all("/api/v1/*", async ({ request, set }) => {
      try {
        const handled = await handleRemaining(request);
        if (handled) return handled;
      } catch (error) {
        if (error instanceof ApiError) {
          set.status = error.status;
          if (error.headers) {
            for (const [key, value] of Object.entries(error.headers)) set.headers[key] = value;
          }
          return errorBody(error.detail);
        }
        throw error;
      }
      set.status = 404;
      return errorBody("Not found");
    })
    .get("/*", async ({ path, request, set }) => {
      if (path.startsWith("/api/v1/")) {
        try {
          const handled = await handleRemaining(request);
          if (handled) return handled;
        } catch (error) {
          if (error instanceof ApiError) {
            set.status = error.status;
            if (error.headers) {
              for (const [key, value] of Object.entries(error.headers)) set.headers[key] = value;
            }
            return errorBody(error.detail);
          }
          throw error;
        }
        set.status = 404;
        return errorBody("Not found");
      }
      if (path.startsWith("/api/")) {
        set.status = 404;
        return errorBody("Not found");
      }
      const index = resolve(frontendDist(), "index.html");
      if (existsSync(index)) return fileResponse(index, { "cache-control": FRONTEND_HTML_CACHE_CONTROL }, "text/html");
      return { message: "Frontend build not found. Run `cd frontend && bun run build`." };
    });

  return app;
}
