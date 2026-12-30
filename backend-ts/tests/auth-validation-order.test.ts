import { afterEach, describe, expect, test } from "bun:test";
import { call, loginAdmin, register, setup, teardown, type App } from "./helpers.ts";

afterEach(teardown);

type ProtectedCase = [method: string, path: string, body?: string];

const UNAUTHENTICATED_CASES: ProtectedCase[] = [
  // Session/dependency-protected routes with invalid path, query, or body.
  ["GET", "/api/v1/submissions/abc/download"],
  ["GET", "/api/v1/submissions/abc/download-metadata"],
  ["GET", "/api/v1/submissions/abc/preview-manifest"],
  ["DELETE", "/api/v1/submissions/abc"],
  ["POST", "/api/v1/submissions/abc/replace"],
  ["PATCH", "/api/v1/submissions/abc/track", "{}"],
  ["POST", "/api/v1/submissions/upload-intents", "{}"],
  ["PUT", "/api/v1/submissions/upload-intents/abc/content"],
  ["DELETE", "/api/v1/submissions/upload-intents/abc"],
  ["POST", "/api/v1/submissions/processing-jobs/abc/cancel"],
  ["DELETE", "/api/v1/song-pool/me/abc"],
  ["PUT", "/api/v1/song-pool/me/abc", "{}"],
  ["POST", "/api/v1/song-pool/me", "{}"],
  ["POST", "/api/v1/banlist/check", "{}"],
  ["GET", `/api/v1/banlist/search?title=${"x".repeat(201)}`],
  ["POST", "/api/v1/guess-game/charts/abc/comments", "{}"],
  ["PUT", "/api/v1/guess-game/charts/abc/author-guess", "{}"],
  ["DELETE", "/api/v1/guess-game/charts/abc/author-guess"],
  ["PUT", "/api/v1/guess-game/charts/abc/designer-guess", "{}"],
  ["DELETE", "/api/v1/guess-game/charts/abc/designer-guess"],
  ["POST", "/api/v1/guess-game/vote", "{}"],
  ["DELETE", "/api/v1/guess-game/vote", "{}"],
  ["POST", "/api/v1/swap/me/roll", "{}"],
  ["POST", "/api/v1/auth/change-password"],
  ["PUT", "/api/v1/auth/me"],
  // Role-protected routes: 401 must also win over path/query/body validation.
  ["GET", "/api/v1/admin/submissions?limit=0"],
  ["GET", "/api/v1/admin/submissions/abc/download"],
  ["POST", "/api/v1/admin/submissions/abc/upload-intents", "{}"],
  ["POST", "/api/v1/admin/submissions/abc/resources/rebuild"],
  ["POST", "/api/v1/admin/submissions/abc/preview/rebuild"],
  ["DELETE", "/api/v1/admin/submissions/abc"],
  ["GET", "/api/v1/admin/banlist/abc/preview"],
  ["POST", "/api/v1/admin/banlist/abc/publish"],
  ["POST", "/api/v1/admin/banlist/aliases", "{}"],
  ["POST", "/api/v1/admin/banlist/import"],
  ["GET", "/api/v1/admin/guess-game/stats/details?limit=0"],
  ["GET", "/api/v1/admin/guess-game/stats?include_details=maybe"],
  ["PUT", "/api/v1/admin/guess-game/charts/abc", "{}"],
  ["POST", "/api/v1/admin/guess-game/charts/import"],
  ["PUT", "/api/v1/admin/guess-game/author-candidates", "{}"],
  ["PUT", "/api/v1/admin/song-pool/abc", "{}"],
  ["DELETE", "/api/v1/admin/song-pool/abc"],
  ["POST", "/api/v1/admin/song-pool/batch-delete", "{}"],
  ["POST", "/api/v1/admin/song-pool/import.csv"],
  ["PUT", "/api/v1/admin/users/abc", "{}"],
  ["POST", "/api/v1/admin/users/reset-password", "{}"],
  ["PUT", "/api/v1/admin/events/current", "{}"],
  ["POST", "/api/v1/admin/events/rotate", "{}"],
  ["PUT", "/api/v1/admin/event/phases", "{}"],
  ["POST", "/api/v1/admin/swap/requests/abc/reject"],
  ["POST", "/api/v1/admin/webhook-integrations", "{}"],
  ["POST", "/api/v1/admin/webhook-integrations/abc/rotate-credentials"],
  ["DELETE", "/api/v1/admin/webhook-integrations/abc"],
];

async function errorDetail(response: Response): Promise<unknown> {
  const payload = (await response.json()) as { detail?: unknown };
  return payload.detail;
}

async function expectUnauthenticated(app: App, method: string, path: string, body?: string) {
  const response = await call(app, method, path, body === undefined ? {} : { json: JSON.parse(body) });
  expect({ method, path, status: response.status }).toEqual({ method, path, status: 401 });
  expect(await errorDetail(response)).toBe("请先登录");
}

describe("FastAPI auth-before-validation ordering", () => {
  test("unauthenticated callers get 401 before path, query, and body validation", async () => {
    const { app } = await setup();
    for (const [method, path, body] of UNAUTHENTICATED_CASES) {
      await expectUnauthenticated(app, method, path, body);
    }
  });

  test("callers without permission get 403 before validation", async () => {
    const { app } = await setup();
    const participant = await register(app, "order-participant");
    const admin = await loginAdmin(app);
    for (const [method, path, body] of UNAUTHENTICATED_CASES) {
      if (!path.startsWith("/api/v1/admin/")) continue;
      const response = await call(app, method, path, {
        cookie: participant,
        ...(body === undefined ? {} : { json: JSON.parse(body) }),
      });
      expect({ method, path, status: response.status }).toEqual({ method, path, status: 403 });
      expect(await errorDetail(response)).toBe("没有权限执行此操作");
    }
    // A seeded admin lacks the owner-only role and gets 403 before body validation.
    const ownerOnly = await call(app, "POST", "/api/v1/admin/webhook-integrations", { cookie: admin, json: {} });
    expect(ownerOnly.status).toBe(403);
    expect(await errorDetail(ownerOnly)).toBe("没有权限执行此操作");
  });

  test("authenticated validation failures stay FastAPI-style 422", async () => {
    const { app } = await setup();
    const participant = await register(app, "order-participant");
    const admin = await loginAdmin(app);

    const intMessage = "Input should be a valid integer, unable to parse string as an integer";
    const download = await call(app, "GET", "/api/v1/submissions/abc/download", { cookie: participant });
    expect(download.status).toBe(422);
    expect(download.headers.get("content-type")).toBe("application/json");
    expect(await download.json()).toEqual({ detail: [{ msg: intMessage }] });

    const deleteSubmission = await call(app, "DELETE", "/api/v1/submissions/abc", { cookie: participant });
    expect(deleteSubmission.status).toBe(422);
    expect(await errorDetail(deleteSubmission)).toEqual([{ msg: intMessage }]);

    const songDelete = await call(app, "DELETE", "/api/v1/song-pool/me/abc", { cookie: participant });
    expect(songDelete.status).toBe(422);
    expect(await errorDetail(songDelete)).toEqual([{ msg: intMessage }]);

    const guessPath = await call(app, "PUT", "/api/v1/guess-game/charts/abc/author-guess", {
      cookie: participant,
      json: { guessed_user_id: 1 },
    });
    expect(guessPath.status).toBe(422);
    expect(await errorDetail(guessPath)).toEqual([{ msg: intMessage }]);

    const searchTooLong = await call(app, "GET", `/api/v1/banlist/search?title=${"x".repeat(201)}`, { cookie: participant });
    expect(searchTooLong.status).toBe(422);
    expect(await errorDetail(searchTooLong)).toEqual([{ msg: "String should have at most 200 characters" }]);

    const changePassword = await call(app, "POST", "/api/v1/auth/change-password", { cookie: participant });
    expect(changePassword.status).toBe(422);
    expect(await errorDetail(changePassword)).toEqual([{ msg: "Field required" }]);

    const songBody = await call(app, "POST", "/api/v1/song-pool/me", { cookie: participant, json: {} });
    expect(songBody.status).toBe(422);
    expect(await errorDetail(songBody)).toEqual(expect.arrayContaining([{ msg: "Field required" }]));

    const adminQuery = await call(app, "GET", "/api/v1/admin/submissions?limit=0", { cookie: admin });
    expect(adminQuery.status).toBe(422);
    expect(await errorDetail(adminQuery)).toEqual([{ msg: "Input should be greater than or equal to 1" }]);

    const adminPath = await call(app, "GET", "/api/v1/admin/banlist/abc/preview", { cookie: admin });
    expect(adminPath.status).toBe(422);
    expect(await errorDetail(adminPath)).toEqual([{ msg: intMessage }]);

    const adminUserPath = await call(app, "PUT", "/api/v1/admin/users/abc", {
      cookie: admin,
      json: { roles: [], identity: "participant", display_name: "", is_active: true },
    });
    expect(adminUserPath.status).toBe(422);
    expect(await errorDetail(adminUserPath)).toEqual([{ msg: intMessage }]);

    const adminUserBody = await call(app, "PUT", "/api/v1/admin/users/1", {
      cookie: admin,
      json: { roles: [], identity: "invalid" },
    });
    expect(adminUserBody.status).toBe(422);
    expect(await errorDetail(adminUserBody)).toEqual(
      expect.arrayContaining([expect.objectContaining({ msg: expect.stringContaining("Input should be") })]),
    );

    const banlistAlias = await call(app, "POST", "/api/v1/admin/banlist/aliases", {
      cookie: admin,
      json: { entry_id: 1, title: "", artist: "" },
    });
    expect(banlistAlias.status).toBe(422);
    expect(await errorDetail(banlistAlias)).toEqual(
      expect.arrayContaining([expect.objectContaining({ msg: "String should have at least 1 character" })]),
    );

    const eventsCurrent = await call(app, "PUT", "/api/v1/admin/events/current", { cookie: admin });
    expect(eventsCurrent.status).toBe(422);
    expect(await errorDetail(eventsCurrent)).toEqual(expect.arrayContaining([expect.objectContaining({ msg: "Field required" })]));

    const rejectLegacy = await call(app, "POST", "/api/v1/admin/swap/requests/abc/reject", { cookie: admin });
    expect(rejectLegacy.status).toBe(422);
    expect(await errorDetail(rejectLegacy)).toEqual([{ msg: intMessage }]);

    // Public routes keep validating immediately for anonymous callers.
    const publicChart = await call(app, "GET", "/api/v1/guess-game/charts/abc");
    expect(publicChart.status).toBe(422);
    expect(await errorDetail(publicChart)).toEqual([{ msg: intMessage }]);
    const publicSse = await call(app, "GET", "/api/v1/events?after=-1");
    expect(publicSse.status).toBe(422);
  });

  test("webhook integration tokens are checked before subscription body validation", async () => {
    const { app, db } = await setup();
    db.query(
      "INSERT INTO user_roles (user_id, role_id) SELECT users.id, roles.id FROM users, roles WHERE users.user_code = 'admin' AND roles.name = 'owner'",
    ).run();
    const owner = await loginAdmin(app);
    const created = await call(app, "POST", "/api/v1/admin/webhook-integrations", { cookie: owner, json: { name: "Bot" } });
    expect(created.status).toBe(201);
    const { integration_token: token } = (await created.json()) as { integration_token: string };

    const missing = await call(app, "PUT", "/api/v1/integrations/webhook-subscription", { json: {} });
    expect(missing.status).toBe(401);
    expect(await errorDetail(missing)).toBe("Missing integration token");

    const invalid = await call(app, "PUT", "/api/v1/integrations/webhook-subscription", {
      json: {},
      headers: { authorization: "Bearer nope" },
    });
    expect(invalid.status).toBe(401);
    expect(await errorDetail(invalid)).toBe("Invalid integration token");

    const malformed = await app.handle(
      new Request("http://localhost/api/v1/integrations/webhook-subscription", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: "{",
      }),
    );
    expect(malformed.status).toBe(422);
    expect(((await malformed.json()) as { detail: Array<{ msg: string }> }).detail[0]?.msg).toContain("JSON decode error");

    const authorized = await call(app, "PUT", "/api/v1/integrations/webhook-subscription", {
      json: {},
      headers: { authorization: `Bearer ${token}` },
    });
    expect(authorized.status).toBe(422);
    expect(await errorDetail(authorized)).toEqual(expect.arrayContaining([expect.objectContaining({ msg: "Field required" })]));
  });

  test("malformed JSON is still rejected before auth like FastAPI body parsing", async () => {
    const { app } = await setup();
    for (const path of ["/api/v1/song-pool/me", "/api/v1/admin/users/reset-password", "/api/v1/auth/change-password"]) {
      const response = await app.handle(
        new Request(`http://localhost${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{",
        }),
      );
      expect({ path, status: response.status }).toEqual({ path, status: 422 });
      expect(((await response.json()) as { detail: Array<{ msg: string }> }).detail[0]?.msg).toContain("JSON decode error");
    }
  });
});
