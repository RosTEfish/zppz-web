import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createHmac } from "node:crypto";
import dns from "node:dns/promises";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { getSettings } from "../src/core/config.ts";
import { addSecondsSqlite } from "../src/core/time.ts";
import { allRows, getRow } from "../src/db/client.ts";
import { cleanupExpiredAssets, isPublicIp, materializePublicationEvents, processNextDelivery, seedPublicationBaseline, validateAssetSignature, validateCallbackUrl } from "../src/modules/webhooks/service.ts";
import { call, loginAdmin, setPhase, setup, teardown, useFakeR2, type App } from "./helpers.ts";

type Received = { url: string; headers: Headers; raw: string; body: any };
type Reply = (received: Received) => Response | Promise<Response>;

const ADMIN = "/api/v1/admin/webhook-integrations";
const SUBSCRIPTION = "/api/v1/integrations/webhook-subscription";
const URL_ONE = "https://bot.example.com/webhooks/zppz";
const OLD = "2026-01-02 03:04:05.000000";

let received: Received[] = [];
let addresses: string[] = [];
let reply: Reply;
const echo: Reply = ({ body }) => Response.json(body.challenge ? { challenge: body.challenge } : { ok: true });

beforeEach(() => {
  received = [];
  addresses = ["8.8.8.8"];
  reply = echo;
  spyOn(dns, "lookup").mockImplementation((async () => {
    if (!addresses.length) throw new Error("ENOTFOUND");
    return addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  }) as never);
  spyOn(globalThis, "fetch").mockImplementation((async (url: string, init: RequestInit) => {
    expect(init.redirect).toBe("manual");
    const raw = Buffer.from(init.body as Uint8Array).toString();
    const item = { url, headers: new Headers(init.headers), raw, body: JSON.parse(raw) };
    received.push(item);
    return reply(item);
  }) as never);
});

afterEach(() => {
  mock.restore();
  teardown();
});

async function start(env: Record<string, string> = {}) {
  const context = await setup(env);
  context.db.query("INSERT INTO user_roles (user_id, role_id) SELECT users.id, roles.id FROM users, roles WHERE users.user_code = 'admin' AND roles.name = 'owner'").run();
  setPhase(context.db, "guess");
  return { ...context, owner: await loginAdmin(context.app) };
}

async function createIntegration(app: App, owner: string) {
  const response = await call(app, "POST", ADMIN, { cookie: owner, json: { name: "Bot" } });
  expect(response.status).toBe(201);
  const body = (await response.json()) as { integration_id: string; integration_token: string; webhook_secret: string };
  return { id: body.integration_id, secret: body.webhook_secret, auth: { authorization: `Bearer ${body.integration_token}` } };
}

function subscribe(app: App, headers: Record<string, string>, callbackUrl = URL_ONE, events = ["chart.published", "chart.updated"]) {
  return call(app, "PUT", SUBSCRIPTION, { headers, json: { callback_url: callbackUrl, events, schema_version: 1 } });
}

async function subscribed(app: App, owner: string, callbackUrl = URL_ONE) {
  const integration = await createIntegration(app, owner);
  const response = await subscribe(app, integration.auth, callbackUrl);
  expect(response.status).toBe(200);
  return { ...integration, endpointId: ((await response.json()) as { id: string }).id };
}

function addSubmission(db: Database, id: number, track = "normal", storagePath = `events/1/submissions/${id}/谱.zip`): void {
  db.query("INSERT INTO songs (id, event_id, submitted_by_id, song_name, artist, song_type, remark, created_at, updated_at) VALUES (?, 1, 1, ?, 'A', 'A', '', ?, ?)").run(id, `Song ${id}`, OLD, OLD);
  db.query(
    `INSERT INTO submissions (id, event_id, user_id, source_song_id, source_kind, track, file_name, storage_path, public_package_status, public_package_message, file_size, review_status, review_note, created_at, updated_at)
     VALUES (?, 1, 1, ?, 'self', ?, 'chart.zip', ?, 'ready', '', 1, 'approved', '', ?, ?)`,
  ).run(id, id, track, storagePath, OLD, OLD);
}

function addChart(db: Database, type: string, sourceId: number | null, options: { title?: string; slot?: string; level?: string; self?: boolean; designer?: string; cover?: string } = {}): number {
  return Number(
    db
      .query(
        `INSERT INTO guess_charts (event_id, title, author, designer, level, lane, guess_group_key, source_submission_type, source_submission_id, source_level_slot, storage_path, cover_path, is_self_selected, plays, created_at, updated_at)
         VALUES (1, ?, 'Artist / 曲師 & <b>', ?, ?, ?, 'k', ?, ?, ?, 'chart-path', ?, ?, 0, ?, ?)`,
      )
      .run(options.title ?? "Song", options.designer ?? 'D"es\\igner', options.level ?? "13", type, type, sourceId, options.slot ?? "4", options.cover ?? "", options.self ? 1 : 0, OLD, OLD).lastInsertRowid,
  );
}

async function addCover(name = "cover.png"): Promise<string> {
  const dir = join(getSettings().assetsDir, "guess-covers");
  mkdirSync(dir, { recursive: true });
  await sharp({ create: { width: 96, height: 64, channels: 3, background: "#2374d8" } }).toFile(join(dir, name));
  return `/api/v1/assets/guess-covers/${name}`;
}

const events = (db: Database) => allRows(db, "SELECT * FROM webhook_events ORDER BY rowid").map((row) => JSON.parse(String(row.payload_json)));
const delivery = (db: Database) => getRow(db, "SELECT * FROM webhook_deliveries ORDER BY id DESC LIMIT 1")!;
const endpoint = (db: Database) => getRow(db, "SELECT * FROM webhook_endpoints")!;
const makeDue = (db: Database) => db.query("UPDATE webhook_deliveries SET next_attempt_at = ? WHERE next_attempt_at IS NOT NULL").run(OLD);

function expectSigned(item: Received, secret: string): void {
  const timestamp = item.headers.get("x-zppz-timestamp")!;
  expect(Math.abs(Date.now() / 1000 - Number(timestamp))).toBeLessThan(10);
  expect(item.headers.get("x-zppz-signature")).toBe(`sha256=${createHmac("sha256", secret).update(`${timestamp}.${item.raw}`).digest("hex")}`);
  expect(item.headers.get("x-zppz-event-id")).toBe(item.body.event_id);
}

describe("publication", () => {
  test("fingerprints and cover signatures equal the ones Python stores", async () => {
    const { db } = await start();
    const title = 'Star "星"\t\u0001\u007f\u2028 😀';
    addSubmission(db, 7);
    addSubmission(db, 8, "j");
    addSubmission(db, 9, "exhibition");
    addChart(db, "normal", 7, { title, slot: "5", level: "14", self: true });
    addChart(db, "normal", 7, { title, slot: "4", level: "13+", self: true });
    addChart(db, "j", 8, { title: "J" });
    addChart(db, "exhibition", 9, { title: "E", slot: "6", level: "15" });
    addChart(db, "admin", null, { title: "Admin", level: "12" });
    expect(await materializePublicationEvents()).toBe(4);
    // Recorded from backend/app/modules/webhooks/service.py running on the same rows.
    expect(allRows(db, "SELECT source_type, source_id, fingerprint FROM chart_publication_states ORDER BY source_type").map((row) => Object.values(row))).toEqual([
      ["admin", 5, "64f15e9a09ec372d378cb532a7a4185b7c1e5d712ca865d11d060b6f792776bd"],
      ["exhibition", 9, "d041156291ee0d7869c011cb085ea5c547acf8a5a9476af576e21c9009077127"],
      ["j", 8, "9c380bc3452426969827537bdf9ad43b29276c666c8f00d22b36c2b3ab738119"],
      ["normal", 7, "4a288646988ca6b5889e2bf554f18be077a795444b96e919d3619a2475e38679"],
    ]);
    const signature = "7559aeac8610c028188448777ed46d256f002b807c1f839729ac9b2a7ab1bbdc";
    expect(() => validateAssetSignature("a".repeat(32), "b".repeat(32), 1_800_000_000, signature)).not.toThrow();
    expect(() => validateAssetSignature("a".repeat(32), "c".repeat(32), 1_800_000_000, signature)).toThrow("Invalid cover URL signature");
    expect(() => validateAssetSignature("a".repeat(32), "b".repeat(32), 1_700_000_000, signature)).toThrow("expired");
  });

  test("updates list what changed, and replacing the file counts as an update", async () => {
    const { db } = await start();
    addSubmission(db, 7);
    const kept = addChart(db, "normal", 7, { slot: "4" });
    const removed = addChart(db, "normal", 7, { slot: "5" });
    expect(await materializePublicationEvents()).toBe(1);
    expect(await materializePublicationEvents()).toBe(0);
    expect(events(db)[0]).toMatchObject({ event_type: "chart.published", source: { type: "normal", id: 7, revision: 1 }, changes: null });

    db.query("UPDATE guess_charts SET title = 'New', level = '13+' WHERE id = ?").run(kept);
    db.query("DELETE FROM guess_charts WHERE id = ?").run(removed);
    addChart(db, "normal", 7, { title: "New", slot: "6" });
    expect(await materializePublicationEvents()).toBe(1);
    expect(events(db)[1]).toMatchObject({
      event_type: "chart.updated",
      source: { revision: 2 },
      changes: {
        changed_fields: ["title"],
        levels_added: [{ slot: "6" }],
        levels_removed: [{ slot: "5", chart_id: removed }],
        levels_changed: [{ slot: "4", before: { level: "13" }, after: { level: "13+" } }],
      },
    });

    db.query("UPDATE submissions SET storage_path = 'events/1/submissions/7/v2.zip'").run();
    expect(await materializePublicationEvents()).toBe(1);
    expect(events(db)[2].changes).toEqual({ changed_fields: [], levels_added: [], levels_removed: [], levels_changed: [] });
  });

  test("hidden, unfinished and missing submissions wait", async () => {
    const { db } = await start();
    addSubmission(db, 7);
    addChart(db, "normal", 7);
    addChart(db, "j", 404);
    setPhase(db, "submission_1");
    expect(await materializePublicationEvents()).toBe(0);
    setPhase(db, "guess");
    db.query("UPDATE submissions SET public_package_status = 'processing'").run();
    expect(await materializePublicationEvents()).toBe(0);
    db.query("UPDATE submissions SET public_package_status = 'ready'").run();
    expect(await materializePublicationEvents()).toBe(1);
    expect(getRow(db, "SELECT last_visibility_key FROM webhook_system_states")).toEqual({ last_visibility_key: "guess:1" });
  });

  test("the baseline records public charts once without announcing them", async () => {
    const { db } = await start();
    addSubmission(db, 7);
    addChart(db, "normal", 7);
    expect(seedPublicationBaseline(db)).toBe(0);
    db.query("DELETE FROM webhook_system_states").run();
    expect(seedPublicationBaseline(db)).toBe(1);
    expect(await materializePublicationEvents()).toBe(0);
    addSubmission(db, 8);
    addChart(db, "normal", 8);
    expect(seedPublicationBaseline(db)).toBe(0);
    expect(await materializePublicationEvents()).toBe(1);
    expect(events(db)).toHaveLength(1);
  });
});

describe("registration", () => {
  test("callback URLs must be public HTTPS on port 443", async () => {
    expect(await validateCallbackUrl(` ${URL_ONE} `)).toBe(URL_ONE);
    expect(await validateCallbackUrl("https://bot.example.com:443/x")).toBe("https://bot.example.com:443/x");
    for (const url of ["http://bot.example.com/", "https://bot.example.com:8443/", "ftp://bot.example.com/", "bot.example.com", "https://user:pw@bot.example.com/", "https://bot.example.com/#x"]) {
      await expect(validateCallbackUrl(url)).rejects.toMatchObject({ status: 422 });
    }
    addresses = ["8.8.8.8", "10.0.0.5"];
    await expect(validateCallbackUrl(URL_ONE)).rejects.toThrow("public IP");
    addresses = [];
    await expect(validateCallbackUrl(URL_ONE)).rejects.toThrow("resolved");
    for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"]) expect([ip, isPublicIp(ip)]).toEqual([ip, true]);
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.31.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "::1", "::", "fe80::1", "fd00::1", "ff02::1", "2001:db8::1", "::ffff:127.0.0.1", "::ffff:8.8.8.8", "64:ff9b::7f00:1", "nope"]) {
      expect([ip, isPublicIp(ip)]).toEqual([ip, false]);
    }
  });

  test("an endpoint becomes active only after it echoes the signed challenge", async () => {
    const { app, db, owner } = await start();
    const { auth, secret } = await createIntegration(app, owner);
    const failures: Array<[Reply, string]> = [
      [() => Response.json({ challenge: "wrong" }), "did not match"],
      [() => Response.json(null), "did not match"],
      [() => new Response("ok"), "must be JSON"],
      [() => new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } }), "HTTP 302"],
      [() => Promise.reject(new Error("connection refused")), "connection refused"],
    ];
    for (const [failure, message] of failures) {
      reply = failure;
      const response = await subscribe(app, auth);
      expect(response.status).toBe(422);
      expect(((await response.json()) as { detail: string }).detail).toContain(message);
      expect(endpoint(db)).toMatchObject({ status: "pending", activated_at: null });
      expect(String(endpoint(db).last_error)).toContain(message);
    }

    reply = echo;
    received = [];
    const active = await subscribe(app, auth);
    expect(await active.json()).toMatchObject({ status: "active", callback_url: URL_ONE, events: ["chart.published", "chart.updated"], last_error: "" });
    expect(received).toHaveLength(1);
    expect(received[0]!.body).toMatchObject({ schema_version: 1, event_type: "webhook.verification" });
    expectSigned(received[0]!, secret);

    await subscribe(app, auth);
    expect(received).toHaveLength(1);
    expect((await subscribe(app, auth, URL_ONE, ["chart.deleted"])).status).toBe(422);
    addresses = ["127.0.0.1"];
    expect((await subscribe(app, auth, "https://internal.example.com/")).status).toBe(422);
    expect(endpoint(db)).toMatchObject({ status: "active", callback_url: URL_ONE });
  });

  test("a callback URL belongs to one integration until it is cancelled", async () => {
    const { app, db, owner } = await start();
    const first = await subscribed(app, owner);
    const second = await createIntegration(app, owner);
    expect((await subscribe(app, second.auth)).status).toBe(409);
    expect((await call(app, "DELETE", SUBSCRIPTION, { headers: first.auth })).status).toBe(204);
    expect((await call(app, "GET", SUBSCRIPTION, { headers: first.auth })).status).toBe(404);
    expect(endpoint(db)).toMatchObject({ status: "revoked", activated_at: null, verified_at: null });
    expect((await subscribe(app, second.auth)).status).toBe(200);
  });

  test("credentials rotated during verification leave the endpoint inactive", async () => {
    const { app, db, owner } = await start();
    const { id, auth } = await createIntegration(app, owner);
    reply = async (item) => {
      expect((await call(app, "POST", `${ADMIN}/${id}/rotate-credentials`, { cookie: owner })).status).toBe(200);
      return echo(item);
    };
    expect((await subscribe(app, auth)).status).toBe(409);
    expect(endpoint(db).status).toBe("pending");
    expect((await subscribe(app, auth)).status).toBe(401);
  });

  test("revoking an integration cancels its queue", async () => {
    const { app, db, owner } = await start();
    const { id, auth } = await subscribed(app, owner);
    addChart(db, "admin", null);
    await materializePublicationEvents();
    expect((await call(app, "DELETE", `${ADMIN}/${id}`, { cookie: owner })).status).toBe(204);
    expect(endpoint(db).status).toBe("revoked");
    expect(delivery(db)).toMatchObject({ status: "cancelled", next_attempt_at: null });
    expect((await call(app, "GET", SUBSCRIPTION, { headers: auth })).status).toBe(401);
    expect((await call(app, "DELETE", `${ADMIN}/${id}`, { cookie: owner })).status).toBe(404);
  });
});

describe("delivery", () => {
  test("every subscriber gets a signed event with a cover it can download", async () => {
    const { app, db, owner } = await start();
    const first = await subscribed(app, owner);
    const second = await subscribed(app, owner, "https://two.example.com/hook");
    addChart(db, "admin", null, { cover: await addCover() });
    received = [];
    await materializePublicationEvents();
    expect(await processNextDelivery()).toBe(true);
    expect(await processNextDelivery()).toBe(true);
    expect(await processNextDelivery()).toBe(false);
    expect(received.map((item) => item.url)).toEqual([URL_ONE, "https://two.example.com/hook"]);
    expectSigned(received[0]!, first.secret);
    expectSigned(received[1]!, second.secret);
    expect(delivery(db)).toMatchObject({ status: "delivered", attempts: 1, response_status: 200, last_error: "" });

    const cover = received[0]!.body.chart_set.cover;
    expect(cover).toMatchObject({ content_type: "image/png", width: 96, height: 64 });
    const url = new URL(cover.url);
    const download = await call(app, "GET", url.href);
    expect(download.status).toBe(200);
    expect(download.headers.get("content-type")).toBe("image/png");
    expect((await download.arrayBuffer()).byteLength).toBe(cover.size_bytes);
    expect((await call(app, "GET", url.href.replace(first.endpointId, second.endpointId))).status).toBe(403);
    db.query("DELETE FROM webhook_deliveries WHERE endpoint_id = ?").run(first.endpointId);
    expect((await call(app, "GET", url.href)).status).toBe(403);
    expect((await call(app, "GET", url.pathname)).status).toBe(422);
  });

  test("R2 covers redirect to a short-lived URL", async () => {
    const { app, db, owner } = await start();
    const r2 = useFakeR2();
    await subscribed(app, owner);
    addChart(db, "admin", null, { cover: await addCover() });
    await materializePublicationEvents();
    await processNextDelivery();
    const response = await call(app, "GET", received.at(-1)!.body.chart_set.cover.url);
    expect(response.status).toBe(307);
    const key = String(getRow(db, "SELECT object_key FROM webhook_event_assets")!.object_key);
    expect(response.headers.get("location")).toBe(`https://r2.example/${key}?type=image%2Fpng&expires=3600`);
    r2.objects.delete(key);
    expect((await call(app, "GET", received.at(-1)!.body.chart_set.cover.url)).status).toBe(404);
  });

  test("an unreadable cover is sent as null, and a storage failure is retried", async () => {
    const { app, db, owner } = await start();
    const r2 = useFakeR2();
    await subscribed(app, owner);
    const cover = await addCover("good.png");
    writeFileSync(join(getSettings().assetsDir, "guess-covers", "bad.png"), "not an image");
    addChart(db, "admin", null, { cover: "/x/bad.png" });
    expect(await materializePublicationEvents()).toBe(1);
    await processNextDelivery();
    expect(received.at(-1)!.body.chart_set.cover).toBeNull();

    addChart(db, "admin", null, { cover });
    const putBytes = spyOn(r2, "putBytes").mockRejectedValueOnce(new Error("R2 is down"));
    expect(await materializePublicationEvents()).toBe(0);
    expect(events(db)).toHaveLength(1);
    expect(await materializePublicationEvents()).toBe(1);
    expect(putBytes).toHaveBeenCalledTimes(2);
  });

  test("failures back off, mark the endpoint failing, and stop after seven days", async () => {
    const { app, db, owner } = await start();
    const { id } = await subscribed(app, owner);
    addChart(db, "admin", null);
    await materializePublicationEvents();
    reply = () => new Response("no", { status: 500 });
    const delays = [10, 30, 120, 600, 1800];
    for (const [index, delay] of delays.entries()) {
      const before = Date.now();
      expect(await processNextDelivery()).toBe(true);
      expect(await processNextDelivery()).toBe(false);
      const row = delivery(db);
      expect(row).toMatchObject({ status: "retrying", attempts: index + 1, response_status: 500, last_error: "Webhook returned HTTP 500", lease_until: null });
      expect(Math.abs(Date.parse(`${String(row.next_attempt_at).replace(" ", "T")}Z`) - before - delay * 1000)).toBeLessThan(5000);
      expect(endpoint(db)).toMatchObject({ status: index < 4 ? "active" : "failing", consecutive_failures: index + 1 });
      makeDue(db);
    }

    db.query("UPDATE webhook_deliveries SET created_at = ?").run(addSecondsSqlite(-7 * 86_400 - 1));
    await processNextDelivery();
    expect(delivery(db)).toMatchObject({ status: "failed", next_attempt_at: null });
    expect(await processNextDelivery()).toBe(false);
    const listed = (await (await call(app, "GET", ADMIN, { cookie: owner })).json()) as Array<Record<string, unknown>>;
    expect(listed[0]).toMatchObject({ pending_deliveries: 0, failed_deliveries: 1, endpoint: { status: "failing" } });

    reply = echo;
    expect(await (await call(app, "POST", `${ADMIN}/${id}/retry-failed`, { cookie: owner })).json()).toMatchObject({ retried: 1 });
    expect(delivery(db)).toMatchObject({ status: "retrying", attempts: 0, last_error: "" });
    await processNextDelivery();
    expect(delivery(db).status).toBe("delivered");
    expect(endpoint(db)).toMatchObject({ status: "active", consecutive_failures: 0, last_error: "" });
  });

  test("later events wait for earlier ones, and expired leases are picked up again", async () => {
    const { app, db, owner } = await start();
    await subscribed(app, owner);
    const chart = addChart(db, "admin", null);
    await materializePublicationEvents();
    db.query("UPDATE guess_charts SET level = '14' WHERE id = ?").run(chart);
    await materializePublicationEvents();
    received = [];
    reply = () => new Response(null, { status: 503 });
    expect(await processNextDelivery()).toBe(true);
    expect(await processNextDelivery()).toBe(false);
    db.query("UPDATE webhook_deliveries SET status = 'delivering', lease_until = ? WHERE status = 'retrying'").run(addSecondsSqlite(30));
    expect(await processNextDelivery()).toBe(false);
    db.query("UPDATE webhook_deliveries SET lease_until = ? WHERE status = 'delivering'").run(OLD);
    reply = echo;
    expect(await processNextDelivery()).toBe(true);
    expect(await processNextDelivery()).toBe(true);
    expect(received.map((item) => item.body.event_type)).toEqual(["chart.published", "chart.published", "chart.updated"]);
  });

  test("a callback that now resolves to a private address is not contacted", async () => {
    const { app, db, owner } = await start();
    await subscribed(app, owner);
    addChart(db, "admin", null);
    await materializePublicationEvents();
    received = [];
    addresses = ["169.254.169.254"];
    await processNextDelivery();
    expect(received).toHaveLength(0);
    expect(delivery(db)).toMatchObject({ status: "retrying", response_status: null, last_error: "callback_url must resolve only to public IP addresses" });
  });

  test("cancelling during a request does not revive the subscription", async () => {
    const { app, db, owner } = await start();
    const { auth } = await subscribed(app, owner);
    addChart(db, "admin", null);
    await materializePublicationEvents();
    reply = async (item) => {
      await call(app, "DELETE", SUBSCRIPTION, { headers: auth });
      return echo(item);
    };
    await processNextDelivery();
    expect(delivery(db).status).toBe("cancelled");
    expect(endpoint(db).status).toBe("revoked");
  });

  test("test events are queued once per minute", async () => {
    const { app, db, owner } = await start();
    const { auth } = await subscribed(app, owner);
    expect((await call(app, "POST", `${SUBSCRIPTION}/test`, { headers: auth })).status).toBe(202);
    expect((await call(app, "POST", `${SUBSCRIPTION}/test`, { headers: auth })).status).toBe(429);
    await processNextDelivery();
    expect(received.at(-1)!.body).toMatchObject({ event_type: "webhook.test", source: { type: "test", id: 0 } });
    expect(delivery(db).status).toBe("delivered");
  });
});

test("expired covers are deleted from storage before their rows", async () => {
  const { db, dir } = await start();
  const cover = await addCover();
  addChart(db, "admin", null, { cover });
  addChart(db, "admin", null, { cover });
  await materializePublicationEvents();
  const [old, recent] = allRows(db, "SELECT id, object_key FROM webhook_event_assets ORDER BY rowid");
  db.query("UPDATE webhook_event_assets SET created_at = ? WHERE id = ?").run(OLD, old!.id as string);
  expect(await cleanupExpiredAssets()).toBe(1);
  expect(existsSync(join(dir, String(old!.object_key)))).toBe(false);
  expect(existsSync(join(dir, String(recent!.object_key)))).toBe(true);
  expect(allRows(db, "SELECT id FROM webhook_event_assets")).toEqual([{ id: recent!.id }]);

  const r2 = useFakeR2();
  db.query("UPDATE webhook_event_assets SET created_at = ?").run(OLD);
  r2.failNext.add("delete");
  expect(await cleanupExpiredAssets()).toBe(0);
  expect(allRows(db, "SELECT id FROM webhook_event_assets")).toHaveLength(1);
  expect(await cleanupExpiredAssets()).toBe(1);
});
