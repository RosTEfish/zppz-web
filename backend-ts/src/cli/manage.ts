import { getDb } from "../db/client.ts";
import { ensureRoles, loadUserByCode, setUserRoles } from "../core/session.ts";
import { utcNowSqlite } from "../core/time.ts";

const [command, ...args] = process.argv.slice(2);

if (command === "set-owner") {
  const flag = args.indexOf("--user-code");
  const userCode = flag >= 0 ? args[flag + 1] : args[0];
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
  const owners = db
    .query(
      "SELECT users.id FROM users JOIN user_roles ON user_roles.user_id = users.id JOIN roles ON roles.id = user_roles.role_id WHERE roles.name = 'owner'",
    )
    .all() as Array<{ id: number }>;
  for (const owner of owners) {
    if (owner.id === target.id) continue;
    const current = loadUserByCode(db, (db.query("SELECT user_code FROM users WHERE id = ?").get(owner.id) as { user_code: string }).user_code)!;
    const next = current.roles.filter((role) => role.name !== "owner").map((role) => role.id);
    if (!current.roles.some((role) => role.name === "admin")) next.push(roles.admin!.id);
    setUserRoles(db, owner.id, next);
  }
  if (!target.roles.some((role) => role.name === "owner")) {
    setUserRoles(db, target.id, [...target.roles.map((role) => role.id), roles.owner!.id]);
  }
  db.query("UPDATE users SET updated_at = ? WHERE id = ?").run(utcNowSqlite(), target.id);
  console.log(JSON.stringify({ user_code: userCode, changed: true }));
} else if (command === "storage-check" || command === "preview-check" || command === "worker-check" || command === "worker-recover") {
  console.log(`${command}: bun backend check is not fully implemented yet`);
} else {
  console.error("usage: bun src/cli/manage.ts <set-owner|storage-check|preview-check|worker-check|worker-recover>");
  process.exit(1);
}
