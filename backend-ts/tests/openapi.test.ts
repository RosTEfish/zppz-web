import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetSettingsCache } from "../src/core/config.ts";
import { buildOpenApiDocument } from "../src/openapi/document.ts";
import { discoverBunRoutes } from "../src/openapi/discoverRoutes.ts";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "zppz-openapi-"));
resetSettingsCache();

describe("bun openapi export", () => {
  test("discovers contest routes from the Bun handlers", () => {
    const routes = discoverBunRoutes();
    const keys = new Set(routes.map((route) => `${route.method} ${route.path}`));
    expect(keys.has("POST /api/v1/auth/login")).toBe(true);
    expect(keys.has("GET /api/v1/guess-game/charts/{chart_id}")).toBe(true);
    expect(keys.has("PUT /api/v1/guess-game/charts/{chart_id}/author-guess")).toBe(true);
    expect(keys.has("POST /api/v1/submissions")).toBe(true);
    expect(keys.has("POST /api/v1/song-pool/me")).toBe(true);
    expect(keys.has("GET /health")).toBe(true);
  });

  test("exports an OpenAPI document from the Bun route inventory", async () => {
    const document = await buildOpenApiDocument();
    expect(document.openapi).toBe("3.1.0");
    expect(document.paths["/api/v1/auth/login"]?.post).toBeTruthy();
    expect(document.paths["/api/v1/guess-game/charts/{chart_id}"]?.get).toBeTruthy();
    expect(document.paths["/api/v1/submissions"]?.post).toBeTruthy();
    expect(document.info.description).toContain("Bun backend route inventory");
    const login = document.paths["/api/v1/auth/login"]?.post as { requestBody?: { content?: Record<string, { schema?: { required?: string[] } }> } };
    expect(login.requestBody?.content?.["application/json"]?.schema?.required).toEqual(["user_code", "password"]);
  });
});
