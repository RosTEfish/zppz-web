import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetSettingsCache } from "../src/core/config.ts";
import { closeDb, openDatabase, setDb } from "../src/db/client.ts";
import { prepareDatabase } from "../src/db/prepare.ts";
import { createApp } from "../src/http/app.ts";
import { resetLoginAttempts } from "../src/modules/auth/rateLimit.ts";

async function withApp() {
  const dir = mkdtempSync(join(tmpdir(), "zppz-auth-"));
  process.env.DATA_DIR = dir;
  process.env.DATABASE_URL = `sqlite:///${join(dir, "app.db")}`;
  process.env.ADMIN_SEED_PASSWORD = "change-me-please";
  process.env.ADMIN_SEED_CODE = "admin";
  process.env.SECRET_KEY = "test-secret-key-value";
  process.env.WEBHOOK_SIGNING_MASTER_KEY = "test-webhook-signing-key";
  resetSettingsCache();
  resetLoginAttempts();
  const db = openDatabase(join(dir, "app.db"));
  setDb(db);
  await prepareDatabase(db);
  const app = createApp({ skipSchemaCheck: true });
  return { app, db };
}

afterEach(() => {
  closeDb();
  resetSettingsCache();
});

describe("auth routes", () => {
  test("register, me, logout, and login", async () => {
    const { app } = await withApp();
    const register = await app.handle(
      new Request("http://localhost/api/v1/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_code: "alice", qq_id: "10001", password: "secret1", identity: "participant" }),
      }),
    );
    expect(register.status).toBe(201);
    const cookie = register.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("zppz_session=");
    const me = await app.handle(new Request("http://localhost/api/v1/auth/me", { headers: { cookie } }));
    expect(me.status).toBe(200);
    const payload = (await me.json()) as { user: { user_code: string } };
    expect(payload.user.user_code).toBe("alice");
    const logout = await app.handle(new Request("http://localhost/api/v1/auth/logout", { method: "POST", headers: { cookie } }));
    expect(logout.status).toBe(200);
    const login = await app.handle(
      new Request("http://localhost/api/v1/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_code: "admin", password: "change-me-please" }),
      }),
    );
    expect(login.status).toBe(200);
  });

  test("legacy bcrypt-sha256 login upgrades the stored hash", async () => {
    const { app, db } = await withApp();
    db.query("UPDATE users SET password_hash = ? WHERE user_code = 'admin'").run(
      "$bcrypt-sha256$v=2,t=2b,r=4$EDJ48AaOtkhYDdlHWxtpMO$oADsn4LmtxWoY9BgkZyBeSKUddIdHyu",
    );
    const login = await app.handle(
      new Request("http://localhost/api/v1/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_code: "admin", password: "secret123" }),
      }),
    );
    expect(login.status).toBe(200);
    const stored = db.query("SELECT password_hash FROM users WHERE user_code = 'admin'").get() as { password_hash: string };
    expect(stored.password_hash.startsWith("$argon2id$")).toBe(true);
  });

  test("unknown api path matches the Python process", async () => {
    const { app } = await withApp();
    const response = await app.handle(new Request("http://localhost/api/v1/does-not-exist"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ detail: "Not found" });
  });
});
