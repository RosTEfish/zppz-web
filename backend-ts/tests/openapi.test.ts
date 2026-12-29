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
    const login = document.paths["/api/v1/auth/login"]?.post as {
      requestBody?: { content?: Record<string, { schema?: { $ref?: string; required?: string[] } }> };
    };
    const loginSchema = login.requestBody?.content?.["application/json"]?.schema;
    expect(loginSchema?.$ref).toBe("#/components/schemas/LoginRequest");
    const loginRequest = (document.components as { schemas?: Record<string, { required?: string[] }> } | undefined)?.schemas?.LoginRequest;
    expect(loginRequest?.required).toEqual(["user_code", "password"]);

    const adminZip = document.paths["/api/v1/admin/submissions/download.zip"]?.get as { parameters?: Array<{ name: string }> };
    expect(adminZip.parameters?.map((item) => item.name)).toEqual(["ids", "tracks", "track", "download_token"]);
    const adminMeta = document.paths["/api/v1/admin/submissions/download-metadata"]?.get as { parameters?: Array<{ name: string }> };
    expect(adminMeta.parameters?.map((item) => item.name)).toEqual(["ids", "tracks", "track"]);
    const archive = document.paths["/api/v1/guess-archive/charts"]?.get as {
      parameters?: Array<{ name: string; schema?: { anyOf?: Array<{ type?: string }> } }>;
    };
    expect(archive.parameters?.map((item) => item.name)).toEqual(["event_id", "submitter_user_id"]);
    expect(archive.parameters?.[1]?.schema?.anyOf?.some((item) => item.type === "null")).toBe(true);
    const gameZip = document.paths["/api/v1/guess-game/charts/download.zip"]?.get as {
      parameters?: Array<{ name: string; required?: boolean }>;
    };
    expect(gameZip.parameters?.find((item) => item.name === "ids")?.required).toBe(true);
    expect(gameZip.parameters?.map((item) => item.name)).toContain("download_token");
    const stats = document.paths["/api/v1/admin/guess-game/stats"]?.get as {
      parameters?: Array<{ name: string; schema?: { type?: string } }>;
    };
    expect(stats.parameters?.find((item) => item.name === "include_details")?.schema?.type).toBe("boolean");
    expect(document.paths["/api/v1/submissions"]?.post).toBeTruthy();
    expect(document.paths["/api/v1/submissions/{submission_id}/replace"]?.post).toBeTruthy();
    const chartCreate = (document.components as { schemas?: Record<string, { properties?: Record<string, unknown> }> } | undefined)?.schemas?.GuessChartCreate;
    expect(Object.keys(chartCreate?.properties ?? {})).toEqual(expect.arrayContaining([
      "title",
      "author",
      "designer",
      "level",
      "lane",
      "guess_group_key",
      "is_self_selected",
      "love_vote_bucket_override",
    ]));
  });
});
