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
      requestBody?: { content?: Record<string, { schema?: { required?: string[]; properties?: Record<string, unknown> } }> };
    };
    const loginSchema = login.requestBody?.content?.["application/json"]?.schema;
    expect(loginSchema?.required).toEqual(["user_code", "password"]);
    expect(Object.keys(loginSchema?.properties ?? {})).toEqual(["user_code", "password"]);

    const upload = document.paths["/api/v1/submissions"]?.post as {
      requestBody?: { content?: Record<string, { schema?: { properties?: Record<string, { format?: string }> } }> };
    };
    expect(upload.requestBody?.content?.["multipart/form-data"]?.schema?.properties?.file?.format).toBe("binary");

    const adminZip = document.paths["/api/v1/admin/submissions/download.zip"]?.get as { parameters?: Array<{ name: string }> };
    expect(adminZip.parameters?.map((item) => item.name)).toEqual(["ids", "tracks", "track", "download_token"]);
    const adminMeta = document.paths["/api/v1/admin/submissions/download-metadata"]?.get as { parameters?: Array<{ name: string }> };
    expect(adminMeta.parameters?.map((item) => item.name)).toEqual(["ids", "tracks", "track"]);
    const archive = document.paths["/api/v1/guess-archive/charts"]?.get as {
      parameters?: Array<{ name: string; required?: boolean; schema?: { anyOf?: Array<{ type?: string }> } }>;
    };
    expect(archive.parameters?.map((item) => item.name)).toEqual(["event_id", "submitter_user_id"]);
    expect(archive.parameters?.[1]?.required).toBe(false);
    expect(archive.parameters?.[1]?.schema?.anyOf?.some((item) => item.type === "number")).toBe(true);
    const gameZip = document.paths["/api/v1/guess-game/charts/download.zip"]?.get as {
      parameters?: Array<{ name: string; required?: boolean }>;
    };
    expect(gameZip.parameters?.find((item) => item.name === "ids")?.required).toBe(true);
    expect(gameZip.parameters?.map((item) => item.name)).toContain("download_token");
    const stats = document.paths["/api/v1/admin/guess-game/stats"]?.get as {
      parameters?: Array<{ name: string; schema?: { anyOf?: Array<{ type?: string }> } }>;
    };
    expect(stats.parameters?.find((item) => item.name === "include_details")?.schema?.anyOf?.map((item) => item.type)).toEqual(["boolean", "string"]);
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
    expect(document.paths["/api/v1/events"]?.get).toMatchObject({
      responses: { "200": { content: { "text/event-stream": expect.any(Object) } } },
    });
  });

  test("route discovery does not construct the full app or create data directories", async () => {
    const { existsSync } = await import("node:fs");
    const dir = mkdtempSync(join(tmpdir(), "zppz-discovery-"));
    process.env.DATA_DIR = join(dir, "data");
    resetSettingsCache();
    discoverBunRoutes();
    expect(existsSync(join(dir, "data"))).toBe(false);
  });
});
