import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetSettingsCache } from "../src/core/config.ts";
import { closeDb, openDatabase, setDb } from "../src/db/client.ts";
import { prepareDatabase } from "../src/db/prepare.ts";
import { createApp } from "../src/http/app.ts";
import { resetLoginAttempts } from "../src/modules/auth/rateLimit.ts";
import { buildZip } from "../src/modules/storage/downloads.ts";
import { signPreviewToken, parseLocalAssetToken } from "../src/modules/preview/tokens.ts";

async function withApp() {
  const dir = mkdtempSync(join(tmpdir(), "zppz-routes-"));
  process.env.DATA_DIR = dir;
  process.env.DATABASE_URL = `sqlite:///${join(dir, "app.db")}`;
  process.env.ADMIN_SEED_PASSWORD = "change-me-please";
  process.env.ADMIN_SEED_CODE = "admin";
  process.env.SECRET_KEY = "test-secret-key-value";
  process.env.WEBHOOK_SIGNING_MASTER_KEY = "test-webhook-signing-key";
  process.env.SSE_MAX_POLLS = "1";
  resetSettingsCache();
  resetLoginAttempts();
  const db = openDatabase(join(dir, "app.db"));
  setDb(db);
  await prepareDatabase(db);
  return { app: createApp({ skipSchemaCheck: true }), db, dir };
}

afterEach(() => {
  closeDb();
  resetSettingsCache();
});

describe("remaining api routes", () => {
  test("bootstrap, song pool, banlist, sse, and 422 text", async () => {
    const { app } = await withApp();
    const health = await app.handle(new Request("http://localhost/health"));
    expect(health.status).toBe(200);

    const openapi = await app.handle(new Request("http://localhost/openapi.json"));
    expect(openapi.status).toBe(200);
    const spec = (await openapi.json()) as { paths: Record<string, unknown> };
    expect(spec.paths["/api/v1/auth/login"]).toBeTruthy();

    const missing = await app.handle(
      new Request("http://localhost/api/v1/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_code: "bob" }),
      }),
    );
    expect(missing.status).toBe(422);
    const detail = (await missing.json()) as { detail: Array<{ type: string; msg: string; loc: string[] }> };
    expect(detail.detail.map((item) => item.type)).toEqual(["missing", "missing"]);
    expect(detail.detail.map((item) => item.msg)).toEqual(["Field required", "Field required"]);
    expect(detail.detail.map((item) => item.loc)).toEqual([
      ["body", "qq_id"],
      ["body", "password"],
    ]);

    const shortCode = await app.handle(
      new Request("http://localhost/api/v1/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_code: "b", qq_id: "1", password: "123456" }),
      }),
    );
    expect(shortCode.status).toBe(422);
    const shortDetail = (await shortCode.json()) as { detail: Array<{ type: string; msg: string; loc: string[] }> };
    expect(shortDetail.detail[0]).toMatchObject({
      type: "string_too_short",
      loc: ["body", "user_code"],
      msg: "String should have at least 2 characters",
    });

    const login = await app.handle(
      new Request("http://localhost/api/v1/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ user_code: "admin", password: "change-me-please" }),
      }),
    );
    expect(login.status).toBe(200);
    const cookie = login.headers.get("set-cookie") ?? "";

    const songs = await app.handle(new Request("http://localhost/api/v1/song-pool/me", { headers: { cookie } }));
    expect(songs.status).toBe(200);

    const search = await app.handle(new Request("http://localhost/api/v1/banlist/search?title=test", { headers: { cookie } }));
    expect(search.status).toBe(200);

    const charts = await app.handle(new Request("http://localhost/api/v1/guess-game/charts"));
    expect(charts.status).toBe(200);

    const archive = await app.handle(new Request("http://localhost/api/v1/guess-archive/editions"));
    expect(archive.status).toBe(200);

    const swap = await app.handle(new Request("http://localhost/api/v1/swap/me", { headers: { cookie } }));
    expect([200, 409]).toContain(swap.status);

    const sse = await app.handle(new Request("http://localhost/api/v1/events"));
    expect(sse.status).toBe(200);
    expect(sse.headers.get("content-type")).toContain("text/event-stream");

    const stats = await app.handle(new Request("http://localhost/api/v1/admin/guess-game/stats?scope=all", { headers: { cookie } }));
    expect(stats.status).toBe(200);
    const statsBody = (await stats.json()) as { overview: { charts: number }; chart_stats: unknown[] };
    expect(statsBody.overview.charts).toBe(0);
    expect(Array.isArray(statsBody.chart_stats)).toBe(true);

    const gzip = await app.handle(new Request("http://localhost/api/v1/bootstrap", { headers: { "accept-encoding": "gzip" } }));
    expect(gzip.headers.get("content-encoding")).toBe("gzip");
  });

  test("zip builder and preview tokens round-trip", async () => {
    const zip = await buildZip([{ name: "maidata.txt", data: Buffer.from("&title=demo\n"), stored: false }]);
    expect(zip.subarray(0, 2).toString()).toBe("PK");
    process.env.SECRET_KEY = "test-secret-key-value";
    resetSettingsCache();
    const token = signPreviewToken("preview/maidata.txt", "text/plain", new Date(Date.now() + 60_000));
    expect(parseLocalAssetToken(token)).toEqual({ key: "preview/maidata.txt", mime: "text/plain" });
  });
});
