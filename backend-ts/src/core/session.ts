import { createHash, randomBytes } from "node:crypto";
import type { Database } from "bun:sqlite";
import { getSettings } from "./config.ts";
import { ApiError } from "./errors.ts";
import { addHoursSqlite, isExpired, utcNowSqlite } from "./time.ts";
import type { RoleRow, UserRow } from "./roles.ts";

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function newSessionToken(): string {
  return randomBytes(48).toString("base64url");
}

export function loadUserWithRoles(db: Database, userId: number): UserRow | null {
  const user = db.query("SELECT * FROM users WHERE id = ?").get(userId) as Omit<UserRow, "roles"> | null;
  if (!user) return null;
  const roles = db
    .query(
      "SELECT roles.id, roles.name, roles.label FROM roles JOIN user_roles ON user_roles.role_id = roles.id WHERE user_roles.user_id = ? ORDER BY user_roles.rowid",
    )
    .all(userId) as RoleRow[];
  return { ...user, roles };
}

export function loadUserByCode(db: Database, userCode: string): UserRow | null {
  const user = db.query("SELECT * FROM users WHERE user_code = ?").get(userCode) as Omit<UserRow, "roles"> | null;
  if (!user) return null;
  return loadUserWithRoles(db, user.id);
}

export function extractToken(request: Request): string | null {
  const settings = getSettings();
  const cookie = request.headers.get("cookie") ?? "";
  for (const part of cookie.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === settings.sessionCookieName) return decodeURIComponent(rest.join("="));
  }
  const auth = request.headers.get("authorization") ?? "";
  if (auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  return null;
}

export type SessionRow = {
  id: number;
  user_id: number;
  token_hash: string;
  expires_at: string;
};

export function lookupSession(db: Database, token: string): { session: SessionRow; user: UserRow } | null {
  const session = db.query("SELECT * FROM user_sessions WHERE token_hash = ?").get(hashToken(token)) as SessionRow | null;
  if (!session) return null;
  const user = loadUserWithRoles(db, session.user_id);
  if (!user) return null;
  return { session, user };
}

export function requireUser(db: Database, request: Request): UserRow {
  const token = extractToken(request);
  if (!token) throw new ApiError(401, "请先登录");
  const found = lookupSession(db, token);
  if (!found || isExpired(found.session.expires_at)) throw new ApiError(401, "登录状态已过期");
  if (!found.user.is_active) throw new ApiError(401, "账号不可用");
  return found.user;
}

export function optionalUser(db: Database, request: Request): UserRow | null {
  const token = extractToken(request);
  if (!token) return null;
  const found = lookupSession(db, token);
  if (!found || isExpired(found.session.expires_at) || !found.user.is_active) return null;
  return found.user;
}

export function requireCurrentSession(db: Database, request: Request): { session: SessionRow; user: UserRow } {
  const token = extractToken(request);
  if (!token) throw new ApiError(401, "请先登录");
  const found = lookupSession(db, token);
  if (!found || isExpired(found.session.expires_at)) throw new ApiError(401, "登录状态已过期");
  if (!found.user.is_active) throw new ApiError(401, "账号不可用");
  return found;
}

export function cookieHeader(token: string | null): string {
  const settings = getSettings();
  const parts = [
    `${settings.sessionCookieName}=${token ?? ""}`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    `Max-Age=${token ? settings.sessionExpireHours * 3600 : 0}`,
  ];
  if (settings.secureCookies) parts.push("Secure");
  return parts.join("; ");
}

export function issueSession(db: Database, user: UserRow): { token: string; cookie: string } {
  const settings = getSettings();
  const token = newSessionToken();
  const now = utcNowSqlite();
  db.query("INSERT INTO user_sessions (user_id, token_hash, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(
    user.id,
    hashToken(token),
    addHoursSqlite(settings.sessionExpireHours),
    now,
    now,
  );
  return { token, cookie: cookieHeader(token) };
}

export function revokeRequestSession(db: Database, request: Request): void {
  const token = extractToken(request);
  if (!token) return;
  db.query("DELETE FROM user_sessions WHERE token_hash = ?").run(hashToken(token));
}

const ROLE_DEFS: Record<string, string> = {
  owner: "Owner",
  admin: "管理员",
  pool_editor: "曲池编辑",
  participant: "参赛者",
  audience: "观众",
  guest: "访客",
};

export function ensureRoles(db: Database): Record<string, RoleRow> {
  const existing = db.query("SELECT id, name, label FROM roles").all() as RoleRow[];
  const byName = Object.fromEntries(existing.map((role) => [role.name, role]));
  const now = utcNowSqlite();
  for (const [name, label] of Object.entries(ROLE_DEFS)) {
    if (byName[name]) continue;
    db.query("INSERT INTO roles (name, label, created_at, updated_at) VALUES (?, ?, ?, ?)").run(name, label, now, now);
  }
  const rows = db.query("SELECT id, name, label FROM roles").all() as RoleRow[];
  return Object.fromEntries(rows.map((role) => [role.name, role]));
}

export function setUserRoles(db: Database, userId: number, roleIds: number[]): void {
  db.query("DELETE FROM user_roles WHERE user_id = ?").run(userId);
  for (const roleId of roleIds) {
    db.query("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)").run(userId, roleId);
  }
}
