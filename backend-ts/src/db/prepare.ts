import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Database } from "bun:sqlite";
import { getSettings, repoRoot } from "../core/config.ts";
import { hashPassword } from "../core/password.ts";
import { ensureRoles, setUserRoles } from "../core/session.ts";
import { utcNowSqlite } from "../core/time.ts";
import { migrate } from "./migrate.ts";
import { createBanImport } from "../modules/banlist/service.ts";
import { syncBundledAssets } from "../modules/assets/sync.ts";

export async function seedDefaults(db: Database): Promise<void> {
  const settings = getSettings();
  const roles = ensureRoles(db);
  const current = db.query("SELECT id FROM events WHERE is_current = 1").get() as { id: number } | null;
  const now = utcNowSqlite();
  if (!current) {
    db.query("INSERT INTO events (name, slug, is_current, created_at, updated_at) VALUES (?, ?, 1, ?, ?)").run(
      "这谱谱这 #5",
      "zppz-current",
      now,
      now,
    );
    const event = db.query("SELECT id FROM events WHERE slug = ?").get("zppz-current") as { id: number };
    db.query(
      `INSERT INTO event_settings (
        event_id, participant_song_limit, audience_song_limit, draw_songs_per_participant,
        true_love_vote_limit_below_14, true_love_vote_limit_at_least_14, funny_vote_limit,
        announcement_text, guess_chart_metadata_version, phase_mode, manual_phase, created_at, updated_at
      ) VALUES (?, 5, 3, 1, 3, 3, 3, '', 1, 'auto', NULL, ?, ?)`,
    ).run(event.id, now, now);
  }
  const admin = db.query("SELECT id FROM users WHERE user_code = ?").get(settings.adminSeedCode) as { id: number } | null;
  if (!admin) {
    if (!settings.adminSeedPassword) {
      console.warn("ADMIN_SEED_PASSWORD is not set; skipping default admin seeding.");
    } else {
      db.query(
        "INSERT INTO users (user_code, qq_id, password_hash, identity, display_name, is_active, created_at, updated_at) VALUES (?, '0', ?, 'participant', '赛事管理员', 1, ?, ?)",
      ).run(settings.adminSeedCode, await hashPassword(settings.adminSeedPassword), now, now);
      const created = db.query("SELECT id FROM users WHERE user_code = ?").get(settings.adminSeedCode) as { id: number };
      setUserRoles(db, created.id, [roles.admin!.id, roles.pool_editor!.id, roles.participant!.id]);
    }
  }
  syncPermissionsFile(db, roles);
}

function syncPermissionsFile(db: Database, roles: Record<string, { id: number; name: string }>): void {
  const settings = getSettings();
  const path = resolve(settings.dataDir, "permissions.json");
  if (!existsSync(path)) {
    writeFileSync(
      path,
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
  const payload = JSON.parse(readFileSync(path, "utf8")) as { users?: Array<Record<string, unknown>> };
  for (const row of payload.users ?? []) {
    const userCode = String(row.user_code ?? "").trim();
    if (!userCode) continue;
    const user = db.query("SELECT id FROM users WHERE user_code = ?").get(userCode) as { id: number } | null;
    if (!user) continue;
    if (typeof row.identity === "string") {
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

export function seedPublicationBaseline(db: Database): void {
  const existing = db.query("SELECT id FROM webhook_system_states WHERE id = 1").get();
  if (existing) return;
  const now = utcNowSqlite();
  db.query(
    "INSERT INTO webhook_system_states (id, baseline_completed_at, last_publication_scan_at, last_visibility_key, created_at, updated_at) VALUES (1, ?, NULL, NULL, ?, ?)",
  ).run(now, now, now);
}

export async function prepareDatabase(db: Database): Promise<void> {
  migrate(db);
  await seedDefaults(db);
  seedPublicationBaseline(db);
  const banlist = bundledBanlistPath();
  if (banlist) {
    const digest = fileSha256(banlist);
    const existing = db.query("SELECT id FROM ban_imports WHERE file_sha256 = ? AND status = 'published'").get(digest);
    if (!existing) {
      try {
        const admin = db.query("SELECT id FROM users WHERE user_code = ?").get(getSettings().adminSeedCode) as { id: number } | null;
        await createBanImport(db, banlist.split("/").at(-1) ?? "banlist.xlsx", readFileSync(banlist), admin?.id ?? null, true);
      } catch (error) {
        console.warn("banlist seed skipped:", error instanceof Error ? error.message : error);
      }
    }
  }
  await syncBundledAssets();
}

export function bundledBanlistPath(): string | null {
  const dir = resolve(repoRoot(), "banlist");
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir)
    .filter((name) => name.toLowerCase().endsWith(".xlsx"))
    .sort();
  return files[0] ? resolve(dir, files[0]) : null;
}

export function fileSha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}
