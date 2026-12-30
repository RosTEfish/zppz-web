import { parseArgs } from "node:util";
import { getDb, transaction } from "../db/client.ts";
import { ensureRoles, loadUserByCode, setUserRoles } from "../core/session.ts";
import { utcNowSqlite } from "../core/time.ts";
import { getObjectStore } from "../modules/storage/objectStorage.ts";
import { getSettings, validatePreview } from "../core/config.ts";
import { checkPreviewAssets, manifestPayload } from "../modules/preview/service.ts";
import { migrateExtractedCharts } from "../modules/storage/chartMigration.ts";

const [command, ...argv] = process.argv.slice(2);

if (command === "set-owner") {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { "user-code": { type: "string" } },
    allowPositionals: true,
    strict: false,
  });
  const userCode = (typeof values["user-code"] === "string" ? values["user-code"] : positionals[0]) ?? "";
  if (!userCode) {
    console.error("user_code cannot be empty");
    process.exit(1);
  }
  const db = getDb();
  const roles = ensureRoles(db);
  const target = loadUserByCode(db, userCode);
  if (!target) {
    console.error(`user not found: ${userCode}`);
    process.exit(1);
  }
  if (!target.is_active) {
    console.error(`user is inactive: ${userCode}`);
    process.exit(1);
  }
  const previous: string[] = [];
  transaction(db, () => {
    const owners = db
      .query(
        "SELECT users.id FROM users JOIN user_roles ON user_roles.user_id = users.id JOIN roles ON roles.id = user_roles.role_id WHERE roles.name = 'owner'",
      )
      .all() as Array<{ id: number }>;
    for (const owner of owners) {
      if (owner.id === target.id) continue;
      const current = loadUserByCode(db, (db.query("SELECT user_code FROM users WHERE id = ?").get(owner.id) as { user_code: string }).user_code)!;
      previous.push(current.user_code);
      const next = current.roles.filter((role) => role.name !== "owner").map((role) => role.id);
      if (!current.roles.some((role) => role.name === "admin")) next.push(roles.admin!.id);
      setUserRoles(db, owner.id, next);
    }
    if (!target.roles.some((role) => role.name === "owner")) {
      setUserRoles(db, target.id, [...target.roles.map((role) => role.id), roles.owner!.id]);
    }
    db.query("UPDATE users SET updated_at = ? WHERE id = ?").run(utcNowSqlite(), target.id);
  });
  console.log(`owner set to ${userCode}`);
  if (previous.length) console.log(`previous owners demoted: ${previous.join(", ")}`);
} else if (command === "storage-check") {
  await getObjectStore().check();
  console.log(`object storage check passed (${getObjectStore().backend})`);
} else if (command === "preview-check") {
  validatePreview(getSettings());
  if (!getSettings().previewEnabled) {
    console.log("preview is disabled");
    process.exit(0);
  }
  const db = getDb();
  const bundle = db.query("SELECT * FROM preview_bundles WHERE status = 'ready' ORDER BY updated_at DESC LIMIT 1").get() as Record<string, unknown> | null;
  if (!bundle) {
    console.log("preview configuration passed; no ready manifest exists yet");
    process.exit(0);
  }
  const payload = await manifestPayload(db, bundle, "http://127.0.0.1");
  if (!payload.assets) throw new Error("ready preview bundle did not produce assets");
  await checkPreviewAssets(payload.assets as Record<string, unknown>);
  console.log(`preview manifest check passed (${payload.source_version})`);
} else if (command === "worker-check") {
  const pending = getDb().query("SELECT id FROM submission_processing_jobs WHERE status IN ('queued','processing') LIMIT 1").get();
  console.log(`worker queue check passed (pending=${pending ? "yes" : "no"})`);
} else if (command === "worker-recover") {
  const result = getDb()
    .query("UPDATE submission_processing_jobs SET status='queued', lease_until=NULL, next_attempt_at=?, error_code='', error_message='' WHERE status='processing'")
    .run(utcNowSqlite());
  console.log(`worker recovery queued ${result.changes} interrupted job(s)`);
} else if (command === "migrate-extracted-charts") {
  const { values } = parseArgs({
    args: argv,
    options: {
      "dry-run": { type: "boolean", default: false },
      limit: { type: "string" },
      "event-id": { type: "string" },
    },
    strict: false,
  });
  const dryRun = Boolean(values["dry-run"]);
  const limit = values.limit == null ? null : Number(values.limit);
  const eventId = values["event-id"] == null ? null : Number(values["event-id"]);
  if (values.limit != null && !Number.isInteger(limit)) {
    console.error("--limit must be an integer");
    process.exit(1);
  }
  if (values["event-id"] != null && !Number.isInteger(eventId)) {
    console.error("--event-id must be an integer");
    process.exit(1);
  }
  const result = await migrateExtractedCharts(getDb(), { dryRun, limit, eventId });
  console.log(
    `extracted chart migration ${dryRun ? "dry-run " : ""}scanned=${result.scanned} migrated=${result.migrated} already_extracted=${result.already_extracted} skipped=${result.skipped} failed=${result.failed} deleted_sources=${result.deleted_sources}`,
  );
  for (const error of result.errors) console.log(error);
  process.exit(result.failed ? 1 : 0);
} else {
  console.error("usage: bun src/cli/manage.ts <set-owner|storage-check|preview-check|worker-check|worker-recover|migrate-extracted-charts>");
  process.exit(1);
}
