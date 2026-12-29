import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Database } from "bun:sqlite";
import { getSettings } from "../../core/config.ts";
import { ADMIN_ROLE, OWNER_ROLE, USER_IDENTITIES } from "../../core/roles.ts";
import { utcNowSqlite } from "../../core/time.ts";
import { setUserRoles } from "../../core/session.ts";

export type PermissionsFile = { users?: Array<Record<string, unknown>> };

export function permissionsPath(): string {
  return resolve(getSettings().dataDir, "permissions.json");
}

export function readPermissionsFile(): PermissionsFile | null {
  const path = permissionsPath();
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8")) as PermissionsFile;
}

export function writePermissionsFileAtomic(payload: PermissionsFile, trailingNewline = true): void {
  const path = permissionsPath();
  const temporary = resolve(getSettings().dataDir, `.permissions.json.${crypto.randomUUID().replaceAll("-", "")}.tmp`);
  try {
    writeFileSync(temporary, `${JSON.stringify(payload, null, 2)}${trailingNewline ? "\n" : ""}`, "utf8");
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/** Seed or re-apply permissions.json to existing users. */
export function syncPermissionsFile(db: Database, roles: Record<string, { id: number; name: string }>): void {
  const settings = getSettings();
  let payload: PermissionsFile | null;
  try {
    payload = readPermissionsFile();
  } catch (error) {
    throw new Error(`permissions.json 格式错误: ${error instanceof Error ? error.message : error}`, { cause: error });
  }
  if (!payload) {
    writeFileSync(
      permissionsPath(),
      JSON.stringify(
        {
          users: [
            {
              user_code: settings.adminSeedCode,
              roles: ["admin", "pool_editor", "participant"],
              identity: "participant",
              display_name: "赛事管理员",
              is_active: true,
            },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );
    return;
  }
  for (const row of payload.users ?? []) {
    const userCode = String(row.user_code ?? "").trim();
    if (!userCode) continue;
    const user = db.query("SELECT id FROM users WHERE user_code = ?").get(userCode) as { id: number } | null;
    if (!user) continue;
    if (typeof row.identity === "string" && USER_IDENTITIES.has(row.identity)) {
      db.query("UPDATE users SET identity = ?, updated_at = ? WHERE id = ?").run(row.identity, utcNowSqlite(), user.id);
    }
    if ("display_name" in row) {
      db.query("UPDATE users SET display_name = ?, updated_at = ? WHERE id = ?").run(String(row.display_name ?? ""), utcNowSqlite(), user.id);
    }
    if ("is_active" in row) {
      db.query("UPDATE users SET is_active = ?, updated_at = ? WHERE id = ?").run(row.is_active ? 1 : 0, utcNowSqlite(), user.id);
    }
    if (Array.isArray(row.roles)) {
      const requested = new Set(row.roles.map(String).filter((name) => roles[name] && name !== "owner"));
      const currentRoles = db
        .query("SELECT roles.name FROM roles JOIN user_roles ON user_roles.role_id = roles.id WHERE user_roles.user_id = ?")
        .all(user.id) as Array<{ name: string }>;
      if (currentRoles.some((item) => item.name === "owner")) requested.add("owner");
      setUserRoles(
        db,
        user.id,
        [...requested].map((name) => roles[name]!.id),
      );
    }
  }
}

/** Keep only privileged accounts in permissions.json during a reset. Returns [removedCount, warnings]. */
export function prunePermissionsFile(privilegedCodes: Set<string>): [number, string[]] {
  const path = permissionsPath();
  if (!existsSync(path)) return [0, []];
  let payload: PermissionsFile;
  try {
    payload = JSON.parse(readFileSync(path, "utf8")) as PermissionsFile;
  } catch (error) {
    return [0, [`权限配置未清理：${error instanceof Error ? error.message : String(error)}`]];
  }
  if (!Array.isArray(payload.users)) return [0, ["权限配置未清理：users 不是数组"]];
  const kept = payload.users.filter((row) => row && typeof row === "object" && privilegedCodes.has(String((row as { user_code?: unknown }).user_code ?? "").trim()));
  const removed = payload.users.length - kept.length;
  if (removed === 0) return [0, []];
  payload.users = kept;
  try {
    writePermissionsFileAtomic(payload);
  } catch (error) {
    return [0, [`权限配置未清理：${error instanceof Error ? error.message : String(error)}`]];
  }
  return [removed, []];
}

export function privilegedUserCodes(db: Database): Set<string> {
  return new Set(
    (
      db
        .query(
          `SELECT DISTINCT users.user_code AS user_code FROM users
           JOIN user_roles ON user_roles.user_id = users.id
           JOIN roles ON roles.id = user_roles.role_id
           WHERE roles.name IN (?, ?)`,
        )
        .all(ADMIN_ROLE, OWNER_ROLE) as Array<{ user_code: string }>
    ).map((row) => row.user_code),
  );
}
