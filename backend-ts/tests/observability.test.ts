import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from "bun:test";
import type { Database } from "bun:sqlite";
import { join } from "node:path";
import { utcNowSqlite } from "../src/core/time.ts";
import { getRow } from "../src/db/client.ts";
import { emitContestSignals, resetResponseCounts } from "../src/modules/observability/contestSignals.ts";
import { closeErrorTracking, initErrorTracking, scrubEvent } from "../src/modules/observability/errorTracking.ts";
import { call, loginAdmin, register, setPhase, setup, teardown, type App } from "./helpers.ts";

type SentEvent = {
  message?: string;
  exception?: { values: Array<{ value: string; stacktrace?: unknown }> };
  tags?: Record<string, string>;
  user?: Record<string, string>;
  release?: string;
  environment?: string;
};

/** Stands in for Sentry and keeps the events it is sent. */
const events: SentEvent[] = [];
let sentText = "";
const sentry = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const text = await request.text();
    sentText += text;
    const lines = text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
    lines.forEach((line, index) => {
      if (line.type === "event") events.push(lines[index + 1] as SentEvent);
    });
    return Response.json({});
  },
});
const DSN = `http://public@127.0.0.1:${sentry.port}/1`;

let app: App;
let db: Database;
let dir: string;
let warn: Mock<typeof console.warn>;
let error: Mock<typeof console.error>;
let info: Mock<typeof console.info>;

async function start(env: Record<string, string> = {}): Promise<void> {
  ({ app, db, dir } = await setup(env));
  app
    .get("/test/boom/:id", () => {
      throw new Error("database password=hunter2 is wrong");
    })
    .get("/test/unavailable", () => new Response("later", { status: 503 }))
    .get("/test/slow/:id", async () => {
      await Bun.sleep(60);
      return { ok: true };
    });
}

beforeEach(() => {
  events.length = 0;
  sentText = "";
  resetResponseCounts();
  warn = spyOn(console, "warn").mockImplementation(() => {});
  error = spyOn(console, "error").mockImplementation(() => {});
  info = spyOn(console, "info").mockImplementation(() => {});
});
afterEach(async () => {
  await closeErrorTracking();
  teardown();
  for (const spy of [warn, error, info]) spy.mockRestore();
});
afterAll(() => sentry.stop(true));

/** Response hooks run after the response was returned. */
async function settled(): Promise<void> {
  await Bun.sleep(20);
}
const lines = (spy: Mock<typeof console.warn>, text: string) => spy.mock.calls.map((args) => String(args[0])).filter((line) => line.includes(text));

describe("web process", () => {
  test("an unexpected error is logged and hidden from the client, without a DSN nothing is sent", async () => {
    await start();
    expect(await initErrorTracking()).toBe(false);
    const response = await call(app, "GET", "/test/boom/7");
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ detail: "Internal Server Error" });
    await settled();
    expect(error.mock.calls).toHaveLength(1);
    expect(error.mock.calls[0]![0]).toBe("Unhandled error in GET /test/boom/:id");
    expect((error.mock.calls[0]![1] as Error).message).toContain("database");

    expect((await call(app, "GET", "/api/v1/auth/me")).status).toBe(401);
    expect((await call(app, "POST", "/api/v1/auth/login", { json: {} })).status).toBe(422);
    await settled();
    expect(error.mock.calls).toHaveLength(1);
    expect(events).toEqual([]);
  });

  test("server errors reach Sentry once, with route, stage and user id but no private data", async () => {
    await start({ SENTRY_DSN: DSN, SENTRY_ENVIRONMENT: "test", SENTRY_RELEASE: "abc1234" });
    const cookie = await register(app, "secret-player");
    setPhase(db, "submission_1");
    expect(await initErrorTracking()).toBe(true);
    await call(app, "GET", "/test/boom/7?token=query-secret", { cookie, headers: { authorization: "Bearer header-secret" } });
    await call(app, "GET", "/test/unavailable");
    await call(app, "GET", "/api/v1/auth/me");
    await call(app, "GET", "/api/v1/missing");
    await settled();
    await closeErrorTracking();

    expect(events).toHaveLength(2);
    const [thrown, returned] = events as [SentEvent, SentEvent];
    expect(thrown.exception!.values.map((item) => item.value)).toEqual(["database password=[redacted] is wrong"]);
    expect(thrown.exception!.values[0]!.stacktrace).toBeDefined();
    expect(thrown.tags).toEqual({ route: "/test/boom/:id", stage: "submission_1" });
    expect(thrown.user).toEqual({ id: String(getRow(db, "SELECT id FROM users WHERE user_code = 'secret-player'")!.id) });
    expect(thrown).toMatchObject({ release: "abc1234", environment: "test" });
    expect(returned.message).toBe("HTTP 503 /test/unavailable");
    expect(returned.tags).toEqual({ route: "/test/unavailable", stage: "submission_1" });
    expect(returned.user).toBeUndefined();
    for (const secret of ["query-secret", "header-secret", "secret-player", cookie.split("=")[1]!]) expect(sentText).not.toContain(secret);
  });

  test("a DSN that cannot be used does not stop the application", async () => {
    await start({ SENTRY_DSN: "not a dsn" });
    expect(await initErrorTracking()).toBe(false);
    expect(lines(warn, "Sentry initialization failed")).toHaveLength(1);
    expect((await call(app, "GET", "/health")).status).toBe(200);
  });

  test("events lose credentials, query strings and personal data", () => {
    const scrubbed = scrubEvent({
      type: undefined,
      message: "GET /x?token=abc&page=2",
      user: { id: 4, email: "a@example.com", ip_address: "10.0.0.1" },
      request: { method: "GET", url: "https://example.com/x?token=abc", query_string: "token=abc", cookies: { zppz: "abc" }, data: "abc", env: { A: "abc" }, headers: { Cookie: "abc", Accept: "*/*" } },
      extra: { api_key: "abc", session: { id: "abc" }, nested: [{ secret_key: "abc", id: 1 }] },
    });
    expect(scrubbed).toEqual({
      type: undefined,
      message: "GET /x?token=[redacted]&page=2",
      user: { id: 4 },
      request: { method: "GET", url: "https://example.com/x", headers: { Cookie: "[redacted]", Accept: "*/*" } },
      extra: { api_key: "[redacted]", session: "[redacted]", nested: [{ secret_key: "[redacted]", id: 1 }] },
      sdkProcessingMetadata: undefined,
    });
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(scrubEvent({ type: undefined, extra: circular })).toBeNull();
  });

  test("slow requests are logged with their route, event streams are not", async () => {
    await start({ SLOW_REQUEST_MS: "50" });
    await call(app, "GET", "/health");
    await call(app, "GET", "/test/slow/3?token=abc");
    await settled();
    expect(lines(warn, "slow_request")).toHaveLength(1);
    expect(lines(warn, "slow_request")[0]).toMatch(/^WARNING slow_request method=GET route=\/test\/slow\/:id status=200 duration_ms=\d+\.\d$/);
    teardown();

    await start({ SLOW_REQUEST_MS: "0" });
    warn.mockClear();
    const stream = await call(app, "GET", "/api/v1/events");
    await call(app, "GET", "/health");
    await settled();
    await stream.body?.cancel();
    expect(lines(warn, "slow_request").map((line) => line.split(" ")[3])).toEqual(["route=/health"]);
  });
});

describe("contest signals", () => {
  function addFailures(): void {
    const now = utcNowSqlite();
    db.exec("PRAGMA foreign_keys = OFF");
    db.query(
      `INSERT INTO webhook_endpoints (id, integration_id, callback_url, subscribed_events_json, schema_version, status, consecutive_failures, last_error, created_at, updated_at)
       VALUES ('e1', 'i1', 'https://example.com', '[]', 1, 'failing', 9, '', ?, ?)`,
    ).run(now, now);
  }

  test("the log line is a warning only while something has failed", async () => {
    await start();
    setPhase(db, "submission_1");
    emitContestSignals(db);
    expect(warn.mock.calls).toHaveLength(0);
    const quiet = String(info.mock.calls[0]![0]);
    expect(quiet).toStartWith("INFO contest_signals {");
    expect(JSON.parse(quiet.slice(quiet.indexOf("{")))).toEqual({
      event: "contest_signals",
      stage: "submission_1",
      submission_jobs: { queued: 0, processing: 0, failed: 0 },
      webhook_deliveries: { pending: 0, retrying: 0, delivering: 0, failed: 0 },
      webhook_endpoints_failing: 0,
    });
    addFailures();
    emitContestSignals(db);
    expect(lines(warn, "WARNING contest_signals")[0]).toContain('"webhook_endpoints_failing":1');
  });

  test("metrics use the documented names and count contest responses", async () => {
    await start();
    addFailures();
    const admin = await loginAdmin(app);
    await call(app, "GET", "/api/v1/submissions/me");
    await call(app, "POST", "/api/v1/guess-game/vote", { json: { chart_id: 1, vote_type: "love" } });
    db.exec("ALTER TABLE submissions RENAME TO submissions_gone");
    expect((await call(app, "GET", "/api/v1/admin/submissions", { cookie: admin })).status).toBe(500);
    await settled();
    const text = await (await call(app, "GET", "/api/v1/admin/metrics", { cookie: admin })).text();
    for (const sample of [
      'zppz_submission_jobs{status="failed"} 0',
      'zppz_webhook_deliveries{status="retrying"} 0',
      'zppz_webhook_endpoints{status="failing"} 1',
      'zppz_contest_stage{stage="registration"} 1',
      'zppz_http_responses_total{area="submission",status_class="5xx"} 1',
      'zppz_http_responses_total{area="submission",status_class="other"} 1',
      'zppz_http_responses_total{area="vote",status_class="5xx"} 0',
      'zppz_http_responses_total{area="vote",status_class="other"} 1',
    ]) expect(text.split("\n")).toContain(sample);
  });
});

test("workers report logged errors and the error that stops them", async () => {
  await start();
  db.exec("ALTER TABLE webhook_deliveries RENAME TO webhook_deliveries_gone");
  const run = (worker: string) =>
    Bun.spawn([process.execPath, `src/workers/${worker}.ts`], {
      cwd: join(import.meta.dir, ".."),
      env: { ...process.env, SENTRY_DSN: DSN, DATA_DIR: dir },
      stdout: "pipe",
      stderr: "pipe",
    });

  const submission = run("submissionWorker");
  for (let attempt = 0; attempt < 100 && !events.length; attempt += 1) await Bun.sleep(50);
  submission.kill("SIGTERM");
  expect(await submission.exited).toBe(0);
  expect(await new Response(submission.stderr).text()).toContain("contest signal snapshot failed");
  expect(events.map((event) => event.exception?.values.at(-1)?.value)).toEqual(["no such table: webhook_deliveries"]);

  events.length = 0;
  const webhook = run("webhookWorker");
  expect(await webhook.exited).toBe(1);
  expect(await new Response(webhook.stderr).text()).toContain("no such table: webhook_deliveries");
  expect(events.map((event) => event.exception?.values.at(-1)?.value)).toEqual(["no such table: webhook_deliveries"]);
}, 20_000);
