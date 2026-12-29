import { timingSafeEqual } from "node:crypto";
import { Elysia, t } from "elysia";
import { getSettings } from "../../core/config.ts";
import { ApiError } from "../../core/errors.ts";
import { hashPassword } from "../../core/password.ts";
import { hasAdminAccess, hasRole, isOwner, USER_IDENTITIES, userPayload } from "../../core/roles.ts";
import { ensureRoles, loadUserWithRoles, optionalUser, requireUser, setUserRoles } from "../../core/session.ts";
import { utcNowSqlite } from "../../core/time.ts";
import { getDb, transaction } from "../../db/client.ts";
import { resetAllData } from "../../modules/admin/reset.ts";
import { metricsText } from "../../modules/observability/contestSignals.ts";
import { requireRolesBeforeValidation } from "../authGuard.ts";
import { setSessionCookie } from "../cookies.ts";
import { currentEventId, requireRoles } from "../helpers.ts";
import { userIdParam } from "../params.ts";
import { RESET_CONFIRMATION } from "../../../../shared/contracts.ts";

export function createAdminRoutes() {
  return new Elysia({ name: "admin-routes" })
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
    .put(
      "/api/v1/admin/users/:user_id",
      ({ request, params, body }) => {
        const db = getDb();
        const actor = requireUser(db, request);
        requireRoles(actor, ["admin"]);
        const user = loadUserWithRoles(db, Number(params.user_id));
        if (!user) throw new ApiError(404, "用户不存在");
        const requestedRoles = new Set((Array.isArray(body.roles) ? body.roles : []).map(String));
        const targetIsOwner = isOwner(user);
        const targetIsAdmin = hasRole(user, "admin");
        if (requestedRoles.has("owner") !== targetIsOwner) throw new ApiError(403, "owner role can only be changed by the backend CLI");
        const nextActive = body.is_active !== false;
        if (targetIsOwner && nextActive !== Boolean(user.is_active)) throw new ApiError(403, "owner account status can only be changed by the backend CLI");
        if (!isOwner(actor)) {
          if (requestedRoles.has("admin") !== targetIsAdmin) throw new ApiError(403, "only the owner can change administrator roles");
          if ((targetIsAdmin || targetIsOwner) && nextActive !== Boolean(user.is_active)) throw new ApiError(403, "only the owner can change privileged account status");
        }
        transaction(db, () => {
          const removesActiveAdmin = Boolean(user.is_active) && targetIsAdmin && (!requestedRoles.has("admin") || !nextActive);
          if (removesActiveAdmin) {
            const another = db
              .query(
                "SELECT users.id FROM users JOIN user_roles ON user_roles.user_id = users.id JOIN roles ON roles.id = user_roles.role_id WHERE roles.name IN ('admin','owner') AND users.is_active = 1 AND users.id != ? LIMIT 1",
              )
              .get(user.id);
            if (!another) throw new ApiError(409, "至少需要保留一名启用中的管理员");
          }
          const roles = ensureRoles(db);
          const requested = new Set([...requestedRoles].filter((name) => roles[name] && name !== "owner" && !USER_IDENTITIES.has(name)));
          if (targetIsOwner) requested.add("owner");
          const identity = String(body.identity ?? user.identity);
          if (roles[identity]) requested.add(identity);
          db.query("UPDATE users SET display_name=?, identity=?, is_active=?, updated_at=? WHERE id=?").run(String(body.display_name ?? user.display_name), identity, nextActive ? 1 : 0, utcNowSqlite(), user.id);
          setUserRoles(db, user.id, [...requested].map((name) => roles[name]!.id));
        });
        return userPayload(loadUserWithRoles(db, user.id)!);
      },
      {
        ...requireRolesBeforeValidation("admin"),
        params: userIdParam,
        body: t.Object({
          identity: t.Union([t.Literal("participant"), t.Literal("audience"), t.Literal("guest")]),
          roles: t.Array(t.String()),
          display_name: t.Optional(t.String()),
          is_active: t.Optional(t.Boolean()),
        }),
      },
    )
    .post(
      "/api/v1/admin/users/reset-password",
      async ({ request, body }) => {
        const db = getDb();
        const actor = requireUser(db, request);
        requireRoles(actor, ["admin"]);
        const user = loadUserWithRoles(db, body.user_id);
        if (!user) throw new ApiError(404, "用户不存在");
        if (isOwner(user)) throw new ApiError(403, "owner 账号密码不能通过管理接口重置");
        if ((hasRole(user, "admin") || isOwner(user)) && !isOwner(actor)) throw new ApiError(403, "only the owner can reset administrator passwords");
        const passwordHash = await hashPassword(body.new_password);
        transaction(db, () => {
          db.query("UPDATE users SET password_hash=?, updated_at=? WHERE id=?").run(passwordHash, utcNowSqlite(), user.id);
          db.query("DELETE FROM user_sessions WHERE user_id = ?").run(user.id);
        });
        return { message: "密码已重置，该账号的登录会话已全部注销" };
      },
      { ...requireRolesBeforeValidation("admin"), body: t.Object({ user_id: t.Integer(), new_password: t.String({ minLength: 6, maxLength: 128 }) }) },
    )
    .post(
      "/api/v1/admin/reset",
      async ({ request, body, cookie }) => {
        const db = getDb();
        requireRoles(requireUser(db, request), ["admin"]);
        if (body.confirmation !== RESET_CONFIRMATION) throw new ApiError(400, `请输入准确的确认词：${RESET_CONFIRMATION}`);
        const result = await resetAllData(db);
        setSessionCookie(cookie, null);
        return result;
      },
      {
        // FastAPI resolves auth dependencies before validating the body.
        transform: ({ request }) => {
          const db = getDb();
          requireRoles(requireUser(db, request), ["admin"]);
        },
        body: t.Object({ confirmation: t.String({ minLength: 1, maxLength: 100 }) }),
      },
    )
    .get("/api/v1/admin/metrics", ({ request }) => {
      const db = getDb();
      const token = getSettings().metricsToken;
      const presented = (request.headers.get("authorization") ?? "").toLowerCase().startsWith("bearer ") ? (request.headers.get("authorization") ?? "").slice(7).trim() : "";
      if (!(token && presented && presented.length === token.length && timingSafeEqual(Buffer.from(presented), Buffer.from(token)))) {
        const user = optionalUser(db, request);
        if (!user) throw new ApiError(401, "请先登录");
        if (!hasAdminAccess(user)) throw new ApiError(403, "没有权限执行此操作");
      }
      return new Response(metricsText(db), { headers: { "content-type": "text/plain; version=0.0.4; charset=utf-8", "cache-control": "no-store" } });
    });
}
