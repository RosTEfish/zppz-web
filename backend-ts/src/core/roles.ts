import { SONG_POOL_IDENTITIES as SHARED_SONG_POOL_IDENTITIES, USER_IDENTITIES as SHARED_USER_IDENTITIES } from "../../../shared/contracts.ts";

export const OWNER_ROLE = "owner";
export const ADMIN_ROLE = "admin";
export const OWNER_INHERITED_ROLES = new Set([ADMIN_ROLE, "pool_editor"]);
export const USER_IDENTITIES = new Set<string>(SHARED_USER_IDENTITIES);
export const SONG_POOL_IDENTITIES = new Set<string>(SHARED_SONG_POOL_IDENTITIES);

export type RoleRow = { id: number; name: string; label: string };
export type UserRow = {
  id: number;
  user_code: string;
  qq_id: string;
  password_hash: string;
  identity: string;
  display_name: string;
  is_active: number | boolean;
  created_at: string;
  updated_at: string;
  roles: RoleRow[];
};

export function roleNames(user: UserRow): string[] {
  return user.roles.map((role) => role.name);
}

export function hasRole(user: UserRow, role: string): boolean {
  return user.roles.some((item) => item.name === role);
}

export function isOwner(user: UserRow): boolean {
  return hasRole(user, OWNER_ROLE);
}

export function hasAdminAccess(user: UserRow): boolean {
  return isOwner(user) || hasRole(user, ADMIN_ROLE);
}

export function publicUserPayload(user: UserRow): { display_name: string } {
  const name = (user.display_name || "").trim() || user.user_code;
  return { display_name: name };
}

export function userPayload(user: UserRow): Record<string, unknown> {
  return {
    id: user.id,
    user_code: user.user_code,
    qq_id: user.qq_id,
    identity: user.identity,
    display_name: user.display_name,
    roles: roleNames(user),
    is_admin: hasAdminAccess(user),
    is_owner: isOwner(user),
    is_pool_editor: hasRole(user, "pool_editor") || isOwner(user),
    is_active: Boolean(user.is_active),
  };
}
