import type { Server } from "bun";
import { Elysia, t } from "elysia";
import { getSettings } from "../../core/config.ts";
import { ApiError, validationError } from "../../core/errors.ts";
import { clientIpBudgetApplies, resolveClientIp } from "../../core/clientIp.ts";
import { hashPassword, verifyAndUpdatePassword, verifyPassword } from "../../core/password.ts";
import {
  ensureRoles,
  issueSession,
  loadUserByCode,
  loadUserWithRoles,
  requireCurrentSession,
  requireUser,
  revokeRequestSession,
  setUserRoles,
} from "../../core/session.ts";
import { utcNowSqlite } from "../../core/time.ts";
import { USER_IDENTITIES, userPayload } from "../../core/roles.ts";
import { getDb, transaction } from "../../db/client.ts";
import {
  clearLoginFailures,
  clearPasswordChangeFailures,
  loginRetryAfter,
  passwordChangeRetryAfter,
  recordLoginFailure,
  recordPasswordChangeFailure,
  recordRegistration,
  registrationRetryAfter,
} from "../../modules/auth/rateLimit.ts";
import { getPhaseStatus, registrationWindowClosed } from "../../modules/events/phasePolicy.ts";
import { requireCurrentSessionBeforeValidation } from "../authGuard.ts";
import { setSessionCookie } from "../cookies.ts";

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

export function createAuthRoutes() {
  return new Elysia({ name: "auth-routes" })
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
    }, { ...requireCurrentSessionBeforeValidation(), body: t.Object({ old_password: t.String(), new_password: t.String({ minLength: 6, maxLength: 128 }) }) });
}
