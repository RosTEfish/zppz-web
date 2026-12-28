import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { Database } from "bun:sqlite";
import { getSettings, repoRoot } from "../core/config.ts";
import { hashPassword } from "../core/password.ts";
import { USER_IDENTITIES } from "../core/roles.ts";
import { ensureRoles, setUserRoles } from "../core/session.ts";
import { utcNowSqlite } from "../core/time.ts";
import { transaction } from "./client.ts";
import { migrate } from "./migrate.ts";
import { BAN_PARSER_VERSION, createBanImport } from "../modules/banlist/service.ts";
import { seedPublicationBaseline } from "../modules/webhooks/service.ts";
import { syncBundledAssets } from "../modules/assets/sync.ts";
import { rebuildEventCharts } from "../modules/guessGame/sync.ts";
import { drainStorageDeletions } from "../modules/storage/chartStorage.ts";

const GUESS_CHART_METADATA_VERSION = 1;

export async function seedDefaults(db: Database): Promise<void> {
  const settings = getSettings();
  const findAdmin = () => db.query("SELECT id FROM users WHERE user_code = ?").get(settings.adminSeedCode) as { id: number } | null;
  const passwordHash = !findAdmin() && settings.adminSeedPassword ? await hashPassword(settings.adminSeedPassword) : null;
  transaction(db, () => {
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
    if (!findAdmin()) {
      if (!passwordHash) {
        console.warn("ADMIN_SEED_PASSWORD is not set; skipping default admin seeding.");
      } else {
        db.query(
          "INSERT INTO users (user_code, qq_id, password_hash, identity, display_name, is_active, created_at, updated_at) VALUES (?, '0', ?, 'participant', '赛事管理员', 1, ?, ?)",
        ).run(settings.adminSeedCode, passwordHash, now, now);
        const created = db.query("SELECT id FROM users WHERE user_code = ?").get(settings.adminSeedCode) as { id: number };
        setUserRoles(db, created.id, [roles.admin!.id, roles.pool_editor!.id, roles.participant!.id]);
      }
    }
    syncPermissionsFile(db, roles);
  });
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
  let payload: { users?: Array<Record<string, unknown>> };
  try {
    payload = JSON.parse(readFileSync(path, "utf8")) as typeof payload;
  } catch (error) {
    throw new Error(`permissions.json 格式错误: ${error instanceof Error ? error.message : error}`, { cause: error });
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

export async function prepareDatabase(db: Database): Promise<void> {
  migrate(db);
  await seedDefaults(db);
  await seedBundledBanlist(db);
  await backfillGuessChartMetadata(db);
  seedPublicationBaseline(db);
  await drainStorageDeletions(db);
  await syncBundledAssets();
}

/** Publish the bundled Ban list on a new database, or again when it is published but was parsed by older code. */
export async function seedBundledBanlist(db: Database): Promise<void> {
  const path = bundledBanlistPath();
  if (!path) return;
  const raw = readFileSync(path);
  const digest = createHash("sha256").update(raw).digest("hex");
  const { total, current, published } = db
    .query(
      `SELECT COUNT(*) AS total,
         COUNT(*) FILTER (WHERE file_sha256 = ?1 AND parser_version = ?2) AS current,
         COUNT(*) FILTER (WHERE file_sha256 = ?1 AND status = 'published') AS published
       FROM ban_imports`,
    )
    .get(digest, BAN_PARSER_VERSION) as { total: number; current: number; published: number };
  // Any other import is a choice an administrator made.
  if (current || (total && !published)) return;
  const admin = db.query("SELECT id FROM users WHERE user_code = ?").get(getSettings().adminSeedCode) as { id: number } | null;
  await createBanImport(db, basename(path), raw, admin?.id ?? null, true);
}

/** Read chart details from the stored archives once for events that predate them. A failure is retried by the next deployment. */
export async function backfillGuessChartMetadata(db: Database): Promise<void> {
  const events = db.query("SELECT event_id FROM event_settings WHERE guess_chart_metadata_version < ?").all(GUESS_CHART_METADATA_VERSION) as Array<{ event_id: number }>;
  for (const { event_id: eventId } of events) {
    try {
      await rebuildEventCharts(db, eventId);
      db.query("UPDATE event_settings SET guess_chart_metadata_version = ? WHERE event_id = ?").run(GUESS_CHART_METADATA_VERSION, eventId);
    } catch (error) {
      console.error(`Guess chart backfill failed for event ${eventId}; the next deployment retries it`, error);
    }
  }
}

function bundledBanlistPath(): string | null {
  const dir = resolve(repoRoot(), "banlist");
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir)
    .filter((name) => name.toLowerCase().endsWith(".xlsx"))
    .sort();
  return files[0] ? resolve(dir, files[0]) : null;
}
