import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import dns from "node:dns/promises";
import { existsSync, readFileSync } from "node:fs";
import { BlockList, isIP } from "node:net";
import { basename, extname, resolve } from "node:path";
import type { Database } from "bun:sqlite";
import sharp from "sharp";
import { getSettings } from "../../core/config.ts";
import { ApiError } from "../../core/errors.ts";
import { hashToken } from "../../core/session.ts";
import { addSecondsSqlite, formatNaiveJson, parseSqliteUtc, utcIso, utcNowSqlite } from "../../core/time.ts";
import { allRows, getDb, getRow, transaction, type Row } from "../../db/client.ts";
import { currentEventId } from "../../http/helpers.ts";
import { ALWAYS_PUBLIC_CHART_SOURCE_TYPES, can, getPhaseStatus } from "../events/phasePolicy.ts";
import { getObjectStore } from "../storage/objectStorage.ts";

const SUPPORTED_EVENTS = ["chart.published", "chart.updated"];
const DELIVERY_STATUSES = ["pending", "retrying", "delivering"];
const LEASE_SECONDS = 60;
const RETRY_WINDOW_MS = 7 * 86_400_000;
const RETRY_DELAYS = [10, 30, 120, 600, 1800, 7200, 21600, 43200, 86400];
const FAILING_AFTER = 5;
const REQUEST_TIMEOUT_MS = 10_000;

const newId = () => crypto.randomUUID().replaceAll("-", "");
const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const compare = (first: string, second: string) => (first < second ? -1 : first > second ? 1 : 0);

/** Same bytes as Python's `json.dumps(sort_keys=True, separators=(",", ":"))`. Stored fingerprints depend on it. */
function sortedJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([first], [second]) => compare(first, second))) : item,
  );
}

function subscribedEvents(endpoint: Row): string[] {
  try {
    return (JSON.parse(String(endpoint.subscribed_events_json)) as string[]).filter((item) => SUPPORTED_EVENTS.includes(item));
  } catch {
    return [];
  }
}

const endpointFor = (db: Database, integration: Row) => getRow(db, "SELECT * FROM webhook_endpoints WHERE integration_id = ?", integration.id);

export function issueIntegrationToken(): string {
  return `zppz_whk_${randomBytes(32).toString("base64url")}`;
}

export function deriveWebhookSecret(integration: Record<string, unknown>): string {
  return createHmac("sha256", getSettings().webhookSigningMasterKey)
    .update(`webhook-signing-v1:${integration.id}:${integration.secret_generation}`)
    .digest("hex");
}

export function signPayload(secret: string, timestamp: number, body: Uint8Array): string {
  return createHmac("sha256", secret).update(Buffer.concat([Buffer.from(String(timestamp)), Buffer.from("."), Buffer.from(body)])).digest("hex");
}

export function integrationFromRequest(request: Request, db: Database) {
  const auth = request.headers.get("authorization") ?? "";
  if (!auth.toLowerCase().startsWith("bearer ")) throw new ApiError(401, "Missing integration token");
  const token = auth.slice(7).trim();
  const integration = db.query("SELECT * FROM webhook_integrations WHERE token_hash = ? AND is_active = 1").get(hashToken(token)) as Record<
    string,
    unknown
  > | null;
  if (!integration) throw new ApiError(401, "Invalid integration token");
  return integration;
}

export function endpointPayload(endpoint: Record<string, unknown>) {
  return {
    id: endpoint.id,
    callback_url: endpoint.callback_url,
    events: subscribedEvents(endpoint),
    schema_version: endpoint.schema_version,
    status: endpoint.status,
    activated_at: formatNaiveJson(endpoint.activated_at as string | null),
    verified_at: formatNaiveJson(endpoint.verified_at as string | null),
    consecutive_failures: endpoint.consecutive_failures,
    last_success_at: formatNaiveJson(endpoint.last_success_at as string | null),
    last_failure_at: formatNaiveJson(endpoint.last_failure_at as string | null),
    last_error: endpoint.last_error,
  };
}

export function integrationPayload(db: Database, integration: Record<string, unknown>) {
  const endpoint = endpointFor(db, integration);
  const counts = { pending: 0, failed: 0 };
  if (endpoint) {
    const rows = db.query("SELECT status, COUNT(*) AS n FROM webhook_deliveries WHERE endpoint_id = ? GROUP BY status").all(endpoint.id as string) as Array<{
      status: string;
      n: number;
    }>;
    for (const row of rows) {
      if (row.status === "failed") counts.failed = row.n;
      if (DELIVERY_STATUSES.includes(row.status)) counts.pending += row.n;
    }
  }
  return {
    id: integration.id,
    name: integration.name,
    token_prefix: integration.token_prefix,
    is_active: Boolean(integration.is_active),
    created_at: formatNaiveJson(integration.created_at as string),
    revoked_at: formatNaiveJson(integration.revoked_at as string | null),
    endpoint: endpoint ? endpointPayload(endpoint) : null,
    pending_deliveries: counts.pending,
    failed_deliveries: counts.failed,
  };
}

export function createIntegration(db: Database, name: string, ownerId: number) {
  const token = issueIntegrationToken();
  const id = crypto.randomUUID().replaceAll("-", "");
  const now = utcNowSqlite();
  db.query(
    "INSERT INTO webhook_integrations (id, name, token_hash, token_prefix, secret_generation, created_by_id, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, 1, ?, ?)",
  ).run(id, name.trim(), hashToken(token), `${token.slice(0, 18)}…`, ownerId, now, now);
  const integration = db.query("SELECT * FROM webhook_integrations WHERE id = ?").get(id) as Record<string, unknown>;
  return { integration, token, secret: deriveWebhookSecret(integration) };
}

export function rotateIntegration(db: Database, integration: Row) {
  const token = issueIntegrationToken();
  const fresh = transaction(db, () => {
    db.query("UPDATE webhook_endpoints SET status='pending', verified_at=NULL, last_error='Credentials rotated; registration verification required', updated_at=? WHERE integration_id=?").run(
      utcNowSqlite(),
      integration.id as string,
    );
    return getRow(
      db,
      "UPDATE webhook_integrations SET token_hash=?, token_prefix=?, secret_generation=secret_generation+1, updated_at=? WHERE id=? RETURNING *",
      hashToken(token),
      `${token.slice(0, 18)}…`,
      utcNowSqlite(),
      integration.id,
    )!;
  });
  return { token, secret: deriveWebhookSecret(fresh) };
}

const PRIVATE_IPV4 = new BlockList();
for (const network of [
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24",
  "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4",
]) {
  const [address, prefix] = network.split("/");
  PRIVATE_IPV4.addSubnet(address!, Number(prefix), "ipv4");
}
const GLOBAL_IPV6 = new BlockList();
GLOBAL_IPV6.addSubnet("2000::", 3, "ipv6");
const SPECIAL_IPV6 = new BlockList();
SPECIAL_IPV6.addSubnet("2001::", 23, "ipv6");
SPECIAL_IPV6.addSubnet("2001:db8::", 32, "ipv6");
SPECIAL_IPV6.addSubnet("2002::", 16, "ipv6");
SPECIAL_IPV6.addSubnet("3fff::", 20, "ipv6");

export function isPublicIp(address: string): boolean {
  if (isIP(address) === 4) return !PRIVATE_IPV4.check(address, "ipv4");
  return isIP(address) === 6 && GLOBAL_IPV6.check(address, "ipv6") && !SPECIAL_IPV6.check(address, "ipv6");
}

/** Checked at registration and before every delivery, because DNS can change in between. */
export async function validateCallbackUrl(value: string): Promise<string> {
  const normalized = value.trim();
  const url = URL.canParse(normalized) ? new URL(normalized) : null;
  if (!url || url.protocol !== "https:" || url.port) throw new ApiError(422, "callback_url must use public HTTPS on port 443");
  if (url.username || url.password || url.hash) throw new ApiError(422, "callback_url contains unsupported URL components");
  let addresses: string[];
  try {
    addresses = (await dns.lookup(url.hostname.replace(/^\[|\]$/g, ""), { all: true })).map((row) => row.address);
  } catch {
    throw new ApiError(422, "callback_url hostname could not be resolved");
  }
  if (!addresses.length || !addresses.every(isPublicIp)) throw new ApiError(422, "callback_url must resolve only to public IP addresses");
  return normalized;
}

/** POST a signed event. The signature covers the exact bytes that are sent. */
function postSigned(integration: Row, callbackUrl: string, eventId: string, payload: unknown): Promise<Response> {
  const body = Buffer.from(sortedJson(payload));
  const timestamp = Math.floor(Date.now() / 1000);
  return fetch(callbackUrl, {
    method: "POST",
    redirect: "manual",
    body,
    headers: {
      "Content-Type": "application/json",
      "User-Agent": "ZPPZ-Webhook/1.0",
      "X-ZPPZ-Event-ID": eventId,
      "X-ZPPZ-Timestamp": String(timestamp),
      "X-ZPPZ-Signature": `sha256=${signPayload(deriveWebhookSecret(integration), timestamp, body)}`,
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
}

async function verifyEndpoint(integration: Row, callbackUrl: string): Promise<void> {
  const challenge = randomBytes(32).toString("base64url");
  const eventId = newId();
  let response: Response;
  try {
    response = await postSigned(integration, callbackUrl, eventId, {
      schema_version: 1,
      event_id: eventId,
      event_type: "webhook.verification",
      occurred_at: utcIso(new Date()),
      challenge,
    });
  } catch (error) {
    throw new ApiError(422, `Webhook verification failed: ${error instanceof Error ? error.message : error}`);
  }
  if (!response.ok) throw new ApiError(422, `Webhook verification returned HTTP ${response.status}`);
  const echoed = (await response.json().catch(() => {
    throw new ApiError(422, "Webhook verification response must be JSON");
  })) as { challenge?: unknown } | null;
  if (echoed?.challenge !== challenge) throw new ApiError(422, "Webhook verification challenge did not match");
}

export async function upsertEndpoint(db: Database, integration: Row, callbackUrl: string, events: string[], schemaVersion: number): Promise<Row> {
  const url = await validateCallbackUrl(callbackUrl);
  const eventJson = JSON.stringify([...new Set(events)].sort());
  const { endpoint, unchanged } = transaction(db, () => {
    if (getRow(db, "SELECT id FROM webhook_endpoints WHERE callback_url = ? AND integration_id != ? AND status != 'revoked'", url, integration.id)) {
      throw new ApiError(409, "This callback URL is already registered");
    }
    const existing = endpointFor(db, integration);
    if (
      existing &&
      ["active", "failing"].includes(String(existing.status)) &&
      existing.callback_url === url &&
      sortedJson(subscribedEvents(existing).sort()) === eventJson &&
      existing.schema_version === schemaVersion
    ) {
      return { endpoint: existing, unchanged: true };
    }
    const now = utcNowSqlite();
    const row = getRow(
      db,
      `INSERT INTO webhook_endpoints (id, integration_id, callback_url, subscribed_events_json, schema_version, status, consecutive_failures, last_error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'pending', 0, 'Verification pending', ?, ?)
       ON CONFLICT (integration_id) DO UPDATE SET callback_url=excluded.callback_url, subscribed_events_json=excluded.subscribed_events_json, schema_version=excluded.schema_version,
         status='pending', verified_at=NULL, last_error=excluded.last_error, updated_at=excluded.updated_at
       RETURNING *`,
      newId(),
      integration.id,
      url,
      eventJson,
      schemaVersion,
      now,
      now,
    )!;
    return { endpoint: row, unchanged: false };
  });
  if (unchanged) return endpoint;
  try {
    await verifyEndpoint(integration, url);
  } catch (error) {
    const now = utcNowSqlite();
    db.query("UPDATE webhook_endpoints SET last_failure_at=?, last_error=?, updated_at=? WHERE id=? AND status='pending'").run(
      now,
      (error instanceof Error ? error.message : String(error)).slice(0, 500),
      now,
      endpoint.id as string,
    );
    throw error;
  }
  // Credentials or the subscription may have changed while the challenge was in flight.
  const now = utcNowSqlite();
  const active = getRow(
    db,
    `UPDATE webhook_endpoints SET status='active', verified_at=?, activated_at=COALESCE(activated_at, ?), consecutive_failures=0, last_error='', updated_at=?
     WHERE id=? AND status='pending' AND callback_url=? AND subscribed_events_json=?
       AND EXISTS (SELECT 1 FROM webhook_integrations WHERE id=? AND is_active=1 AND secret_generation=?) RETURNING *`,
    now,
    now,
    now,
    endpoint.id,
    url,
    eventJson,
    integration.id,
    integration.secret_generation,
  );
  if (!active) throw new ApiError(409, "Webhook subscription changed during verification");
  return active;
}

function revokeEndpoint(db: Database, integration: Row): void {
  const now = utcNowSqlite();
  const endpoint = getRow(db, "UPDATE webhook_endpoints SET status='revoked', activated_at=NULL, verified_at=NULL, updated_at=? WHERE integration_id=? RETURNING id", now, integration.id);
  if (!endpoint) return;
  db.query("UPDATE webhook_deliveries SET status='cancelled', lease_until=NULL, next_attempt_at=NULL, updated_at=? WHERE endpoint_id=? AND status IN ('pending','retrying','delivering')").run(
    now,
    endpoint.id as string,
  );
}

export function cancelSubscription(db: Database, integration: Row): void {
  transaction(db, () => revokeEndpoint(db, integration));
}

export function activeIntegration(db: Database, id: string): Row {
  const integration = getRow(db, "SELECT * FROM webhook_integrations WHERE id = ? AND is_active = 1", id);
  if (!integration) throw new ApiError(404, "Webhook integration not found");
  return integration;
}

export function revokeIntegration(db: Database, integration: Row): void {
  transaction(db, () => {
    const now = utcNowSqlite();
    db.query("UPDATE webhook_integrations SET is_active=0, revoked_at=?, updated_at=? WHERE id=?").run(now, now, integration.id as string);
    revokeEndpoint(db, integration);
  });
}

function insertEvent(db: Database, eventId: number, payload: { event_id: string; event_type: string; source: { type: string; revision: number } }, sourceId: number, now: string): void {
  db.query(
    "INSERT INTO webhook_events (id, event_id, event_type, source_type, source_id, revision, payload_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(payload.event_id, eventId, payload.event_type, payload.source.type, sourceId, payload.source.revision, sortedJson(payload), now, now);
}

function queueDelivery(db: Database, webhookEventId: string, endpointId: unknown, now: string): void {
  db.query(
    "INSERT INTO webhook_deliveries (webhook_event_id, endpoint_id, status, attempts, next_attempt_at, last_error, created_at, updated_at) VALUES (?, ?, 'pending', 0, ?, '', ?, ?)",
  ).run(webhookEventId, endpointId as string, now, now, now);
}

export function createTestDelivery(db: Database, integration: Row) {
  const endpoint = endpointFor(db, integration);
  if (!endpoint || !["active", "failing"].includes(String(endpoint.status))) throw new ApiError(409, "Webhook endpoint is not active");
  const last = parseSqliteUtc(integration.last_test_at as string | null);
  if (last && Date.now() - last.getTime() < 60_000) throw new ApiError(429, "A test event can be sent once per minute");
  const event = getRow(db, "SELECT * FROM events WHERE id = ?", currentEventId(db))!;
  const id = newId();
  const now = utcNowSqlite();
  const payload = {
    schema_version: 1,
    event_id: id,
    event_type: "webhook.test",
    occurred_at: utcIso(now),
    competition: { id: event.id, slug: event.slug, name: event.name },
    source: { type: "test", id: 0, revision: 1 },
    chart_set: {
      title: "Webhook Test",
      artist: "ZPPZ Arena",
      track: "test",
      is_self_selected: false,
      levels: [{ chart_id: 0, slot: "0", level: "Test", designer: "Webhook" }],
      page_url: `${getSettings().publicBaseUrl}/guess`,
    },
    changes: null,
  };
  transaction(db, () => {
    insertEvent(db, Number(event.id), payload, -randomInt(1, 2_000_000_001), now);
    queueDelivery(db, id, endpoint.id, now);
    db.query("UPDATE webhook_integrations SET last_test_at=?, updated_at=? WHERE id=?").run(now, now, integration.id as string);
  });
  return { id };
}

export function retryFailedDeliveries(db: Database, integration: Row): number {
  const now = utcNowSqlite();
  return db
    .query(
      `UPDATE webhook_deliveries SET status='retrying', attempts=0, next_attempt_at=?, lease_until=NULL, last_error='', updated_at=?
       WHERE status='failed' AND endpoint_id IN (SELECT id FROM webhook_endpoints WHERE integration_id=?)`,
    )
    .run(now, now, integration.id as string).changes;
}

function assetSignature(assetId: string, endpointId: string, expires: number): string {
  return createHmac("sha256", getSettings().webhookSigningMasterKey).update(`webhook-asset-v1:${assetId}:${endpointId}:${expires}`).digest("hex");
}

export function validateAssetSignature(assetId: string, endpointId: string, expires: number, signature: string): void {
  if (expires < Math.floor(Date.now() / 1000)) throw new ApiError(403, "Cover URL has expired");
  const expected = Buffer.from(assetSignature(assetId, endpointId, expires));
  const provided = Buffer.from(signature);
  if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) throw new ApiError(403, "Invalid cover URL signature");
}

/** Claim the oldest due delivery. Each endpoint receives its events in order. */
function claimNextDelivery(db: Database): Row | null {
  const now = utcNowSqlite();
  return getRow(
    db,
    `UPDATE webhook_deliveries SET status='delivering', attempts=attempts+1, lease_until=?, updated_at=?
     WHERE id = (
       SELECT delivery.id FROM webhook_deliveries delivery
       JOIN webhook_endpoints endpoint ON endpoint.id = delivery.endpoint_id
       JOIN webhook_integrations integration ON integration.id = endpoint.integration_id
       WHERE integration.is_active = 1 AND endpoint.status IN ('active','failing')
         AND ((delivery.status IN ('pending','retrying') AND (delivery.next_attempt_at IS NULL OR delivery.next_attempt_at <= ?))
           OR (delivery.status = 'delivering' AND delivery.lease_until < ?))
         AND NOT EXISTS (
           SELECT 1 FROM webhook_deliveries earlier
           WHERE earlier.endpoint_id = delivery.endpoint_id AND earlier.id < delivery.id AND earlier.status IN ('pending','retrying','delivering')
         )
       ORDER BY delivery.created_at, delivery.id LIMIT 1
     ) RETURNING *`,
    addSecondsSqlite(LEASE_SECONDS),
    now,
    now,
    now,
  );
}

export async function processNextDelivery(): Promise<boolean> {
  const db = getDb();
  const delivery = claimNextDelivery(db);
  if (!delivery) return false;
  await deliver(db, delivery);
  return true;
}

async function deliver(db: Database, delivery: Row): Promise<void> {
  const endpoint = getRow(db, "SELECT * FROM webhook_endpoints WHERE id = ?", delivery.endpoint_id)!;
  const integration = getRow(db, "SELECT * FROM webhook_integrations WHERE id = ?", endpoint.integration_id)!;
  const event = getRow(db, "SELECT * FROM webhook_events WHERE id = ?", delivery.webhook_event_id)!;
  let error = "";
  let responseStatus: number | null = null;
  try {
    const url = await validateCallbackUrl(String(endpoint.callback_url));
    const response = await postSigned(integration, url, String(event.id), deliveryPayload(db, event, String(endpoint.id)));
    responseStatus = response.status;
    if (!response.ok) error = `Webhook returned HTTP ${response.status}`;
    void response.body?.cancel().catch(() => undefined);
  } catch (exc) {
    error = (exc instanceof Error ? exc.message : String(exc)) || "Webhook request failed";
  }
  error = error.slice(0, 500);
  const now = utcNowSqlite();
  const expired = Date.now() - parseSqliteUtc(String(delivery.created_at))!.getTime() >= RETRY_WINDOW_MS;
  const status = !error ? "delivered" : expired ? "failed" : "retrying";
  const delay = RETRY_DELAYS[Math.min(Number(delivery.attempts), RETRY_DELAYS.length) - 1]!;
  transaction(db, () => {
    // The delivery may have been cancelled, or the endpoint revoked or rotated, while the request was in flight.
    const saved = db
      .query("UPDATE webhook_deliveries SET status=?, delivered_at=?, next_attempt_at=?, lease_until=NULL, response_status=?, last_error=?, updated_at=? WHERE id=? AND status='delivering' AND attempts=?")
      .run(status, error ? null : now, status === "retrying" ? addSecondsSqlite(delay) : null, responseStatus, error, now, delivery.id as number, delivery.attempts as number);
    if (!saved.changes) return;
    if (error) {
      db.query(
        `UPDATE webhook_endpoints SET consecutive_failures=consecutive_failures+1, last_failure_at=?, last_error=?, updated_at=?,
           status=CASE WHEN consecutive_failures+1 >= ? THEN 'failing' ELSE status END WHERE id=? AND status IN ('active','failing')`,
      ).run(now, error, now, FAILING_AFTER, endpoint.id as string);
    } else {
      db.query("UPDATE webhook_endpoints SET status='active', consecutive_failures=0, last_success_at=?, last_error='', updated_at=? WHERE id=? AND status IN ('active','failing')").run(
        now,
        now,
        endpoint.id as string,
      );
    }
  });
}

type Level = { chart_id: unknown; slot: unknown; level: unknown; designer: unknown };
type ChartSet = { title: unknown; artist: unknown; track: unknown; is_self_selected: boolean; levels: Level[]; page_url: string };
type Source = { type: string; id: number; version: string; fingerprint: string; chartSet: ChartSet; coverPath: string };

/** Charts that are public now, grouped by submission. Submissions that are still processing are left out. */
function publicationSources(db: Database, eventId: number): Source[] {
  const showNormal = can(getPhaseStatus(db), "normal_submission_public");
  const groups = new Map<string, Row[]>();
  for (const chart of allRows(db, "SELECT * FROM guess_charts WHERE event_id = ? ORDER BY id", eventId)) {
    if (!showNormal && !ALWAYS_PUBLIC_CHART_SOURCE_TYPES.has(String(chart.source_submission_type))) continue;
    const key = `${chart.source_submission_type}:${chart.source_submission_id || chart.id}`;
    groups.set(key, [...(groups.get(key) ?? []), chart]);
  }
  const sources: Source[] = [];
  for (const rows of groups.values()) {
    const first = rows[0]!;
    const type = String(first.source_submission_type);
    const id = Number(first.source_submission_id || first.id);
    let version = "";
    if (["normal", "j", "exhibition"].includes(type)) {
      const submission = getRow(
        db,
        `SELECT storage_path FROM submissions WHERE id = ? AND public_package_status = 'ready'
         AND NOT EXISTS (SELECT 1 FROM submission_processing_jobs WHERE result_submission_id = submissions.id AND status IN ('queued','processing'))`,
        id,
      );
      if (!submission) continue;
      version = String(submission.storage_path);
    } else if (type === "admin") {
      version = String(getRow(db, "SELECT storage_path FROM admin_guess_archives WHERE id = ?", id)?.storage_path ?? "");
    }
    const levels = rows
      .toSorted((a, b) => compare(String(a.source_level_slot), String(b.source_level_slot)) || Number(a.id) - Number(b.id))
      .map((row) => ({ chart_id: row.id, slot: row.source_level_slot, level: row.level, designer: row.designer }));
    const summary = { title: first.title, artist: first.author, track: first.lane, is_self_selected: Boolean(first.is_self_selected) };
    sources.push({
      type,
      id,
      version,
      fingerprint: sha256(sortedJson({ ...summary, levels: levels.map(({ slot, level, designer }) => ({ slot, level, designer })), source_version: version })),
      chartSet: { ...summary, levels, page_url: `${getSettings().publicBaseUrl}/guess` },
      coverPath: String(rows.find((row) => row.cover_path)?.cover_path ?? ""),
    });
  }
  return sources;
}

function changesBetween(previous: ChartSet, current: ChartSet) {
  const before = new Map(previous.levels.map((item) => [String(item.slot), item]));
  const after = new Map(current.levels.map((item) => [String(item.slot), item]));
  const slots = [...new Set([...before.keys(), ...after.keys()])].sort();
  return {
    changed_fields: (["title", "artist", "track", "is_self_selected"] as const).filter((key) => previous[key] !== current[key]),
    levels_added: slots.filter((slot) => !before.has(slot)).map((slot) => after.get(slot)),
    levels_removed: slots.filter((slot) => !after.has(slot)).map((slot) => before.get(slot)),
    levels_changed: slots
      .map((slot) => ({ slot, before: before.get(slot), after: after.get(slot) }))
      .filter((item) => item.before && item.after && (item.before.level !== item.after.level || item.before.designer !== item.after.designer)),
  };
}

function savePublicationState(db: Database, eventId: number, source: Source, revision: number, now: string): void {
  db.query(
    `INSERT INTO chart_publication_states (event_id, source_type, source_id, revision, fingerprint, source_version, snapshot_json, first_published_at, last_published_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (event_id, source_type, source_id) DO UPDATE SET revision=excluded.revision, fingerprint=excluded.fingerprint, source_version=excluded.source_version,
       snapshot_json=excluded.snapshot_json, last_published_at=excluded.last_published_at, updated_at=excluded.updated_at`,
  ).run(eventId, source.type, source.id, revision, source.fingerprint, source.version, sortedJson(source.chartSet), now, now, now, now);
}

function visibilityKey(db: Database): string {
  const status = getPhaseStatus(db);
  return `${status.active_phase ?? "None"}:${can(status, "normal_submission_public") ? 1 : 0}`;
}

/** Record charts that are already public, so that enabling webhooks does not announce old charts. Runs once. */
export function seedPublicationBaseline(db: Database): number {
  return transaction(db, () => {
    if (getRow(db, "SELECT id FROM webhook_system_states WHERE id = 1")) return 0;
    const eventId = currentEventId(db);
    const now = utcNowSqlite();
    const sources = publicationSources(db, eventId).filter(
      (source) => !getRow(db, "SELECT id FROM chart_publication_states WHERE event_id = ? AND source_type = ? AND source_id = ?", eventId, source.type, source.id),
    );
    for (const source of sources) savePublicationState(db, eventId, source, 1, now);
    db.query(
      "INSERT INTO webhook_system_states (id, baseline_completed_at, last_publication_scan_at, last_visibility_key, created_at, updated_at) VALUES (1, ?, ?, ?, ?, ?)",
    ).run(now, now, visibilityKey(db), now, now);
    return sources.length;
  });
}

export async function materializePublicationEvents(): Promise<number> {
  const db = getDb();
  const event = getRow(db, "SELECT * FROM events WHERE id = ?", currentEventId(db))!;
  const scannedAt = utcNowSqlite();
  const scannedVisibility = visibilityKey(db);
  let created = 0;
  for (const source of publicationSources(db, Number(event.id))) {
    const state = getRow(db, "SELECT * FROM chart_publication_states WHERE event_id = ? AND source_type = ? AND source_id = ?", event.id, source.type, source.id);
    if (state?.fingerprint === source.fingerprint) continue;
    try {
      await publishSource(db, event, source, state);
      created += 1;
    } catch (error) {
      console.error(`Could not materialize webhook event for ${source.type}:${source.id}`, error);
    }
  }
  // The Python worker continues from these columns after a rollback.
  db.query("UPDATE webhook_system_states SET last_publication_scan_at = ?, last_visibility_key = ?, updated_at = ? WHERE id = 1").run(scannedAt, scannedVisibility, scannedAt);
  return created;
}

async function publishSource(db: Database, event: Row, source: Source, state: Row | null): Promise<void> {
  const id = newId();
  const now = utcNowSqlite();
  const revision = state ? Number(state.revision) + 1 : 1;
  const eventType = state ? "chart.updated" : "chart.published";
  const payload = {
    schema_version: 1,
    event_id: id,
    event_type: eventType,
    occurred_at: utcIso(now),
    competition: { id: event.id, slug: event.slug, name: event.name },
    source: { type: source.type, id: source.id, revision },
    chart_set: source.chartSet,
    changes: state ? changesBetween(JSON.parse(String(state.snapshot_json)) as ChartSet, source.chartSet) : null,
  };
  const cover = await storeCover(id, source.coverPath);
  try {
    transaction(db, () => {
      insertEvent(db, Number(event.id), payload, source.id, now);
      if (cover) {
        db.query(
          "INSERT INTO webhook_event_assets (id, webhook_event_id, object_key, content_type, width, height, size_bytes, sha256, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ).run(newId(), id, cover.objectKey, cover.contentType, cover.width, cover.height, cover.size, cover.sha256, now, now);
      }
      savePublicationState(db, Number(event.id), source, revision, now);
      const endpoints = allRows(
        db,
        `SELECT endpoint.* FROM webhook_endpoints endpoint JOIN webhook_integrations integration ON integration.id = endpoint.integration_id
         WHERE integration.is_active = 1 AND endpoint.activated_at IS NOT NULL AND endpoint.status != 'revoked'`,
      );
      for (const endpoint of endpoints) if (subscribedEvents(endpoint).includes(eventType)) queueDelivery(db, id, endpoint.id, now);
    });
  } catch (error) {
    if (cover) await getObjectStore().delete(cover.objectKey).catch((exc) => console.warn(`Could not remove orphaned webhook asset ${cover.objectKey}`, exc));
    throw error;
  }
}

/** Copy the cover, so the event keeps its image when the chart is replaced. An unreadable cover is published as null. */
async function storeCover(webhookEventId: string, coverPath: string) {
  const file = resolve(getSettings().assetsDir, "guess-covers", basename(coverPath));
  if (!coverPath || !existsSync(file)) return null;
  const bytes = readFileSync(file);
  const image = await sharp(bytes)
    .metadata()
    .catch(() => null);
  if (!image?.format) {
    console.warn(`Webhook cover is not a readable image: ${file}`);
    return null;
  }
  const objectKey = `webhook-events/${webhookEventId}/cover${extname(file).toLowerCase() || ".bin"}`;
  const contentType = `image/${image.format}`;
  await getObjectStore().putBytes(objectKey, bytes, contentType);
  return { objectKey, contentType, width: image.width, height: image.height, size: bytes.length, sha256: sha256(bytes) };
}

function deliveryPayload(db: Database, event: Row, endpointId: string) {
  const payload = JSON.parse(String(event.payload_json)) as { chart_set: Record<string, unknown> };
  const asset = getRow(db, "SELECT * FROM webhook_event_assets WHERE webhook_event_id = ?", event.id);
  if (!asset) {
    payload.chart_set.cover = null;
    return payload;
  }
  const settings = getSettings();
  const expires = Math.floor(Date.now() / 1000) + settings.webhookAssetUrlTtlSeconds;
  const query = new URLSearchParams({ endpoint: endpointId, expires: String(expires), signature: assetSignature(String(asset.id), endpointId, expires) });
  payload.chart_set.cover = {
    url: `${settings.publicBaseUrl}${settings.apiPrefix}/integrations/webhook-assets/${asset.id}?${query}`,
    content_type: asset.content_type,
    width: asset.width,
    height: asset.height,
    size_bytes: asset.size_bytes,
    sha256: asset.sha256,
    expires_at: utcIso(new Date(expires * 1000)),
  };
  return payload;
}

/** Serve a signed cover. R2 objects are redirected to a short-lived URL. */
export async function webhookAssetResponse(db: Database, assetId: string, endpointId: string, expires: number, signature: string): Promise<Response> {
  validateAssetSignature(assetId, endpointId, expires, signature);
  const asset = getRow(db, "SELECT * FROM webhook_event_assets WHERE id = ?", assetId);
  if (!asset) throw new ApiError(404, "Webhook cover asset not found");
  if (!getRow(db, "SELECT id FROM webhook_deliveries WHERE webhook_event_id = ? AND endpoint_id = ? LIMIT 1", asset.webhook_event_id, endpointId)) {
    throw new ApiError(403, "Cover URL is not valid for this endpoint");
  }
  const store = getObjectStore();
  const key = String(asset.object_key);
  const contentType = String(asset.content_type);
  const missing = () => {
    throw new ApiError(404, "Webhook cover asset not found");
  };
  if (store.backend === "r2") {
    await store.head(key).catch(missing);
    const location = await store.createInlineUrl(key, contentType, Math.min(Math.max(expires - Math.floor(Date.now() / 1000), 60), 3600));
    return new Response(null, { status: 307, headers: { location: location!, "cache-control": "private, no-store" } });
  }
  const bytes = await store.getBytes(key).catch(missing);
  return new Response(new Uint8Array(bytes), {
    headers: { "content-type": contentType, "cache-control": "private, max-age=3600", etag: `"${asset.sha256}"`, "content-encoding": "identity" },
  });
}

/** Delete old covers from storage. A row is kept until its object is gone, so failures are retried. */
export async function cleanupExpiredAssets(): Promise<number> {
  const db = getDb();
  const cutoff = addSecondsSqlite(-getSettings().webhookAssetRetentionDays * 86_400);
  let deleted = 0;
  for (const asset of allRows(db, "SELECT id, object_key FROM webhook_event_assets WHERE created_at < ? ORDER BY created_at LIMIT 100", cutoff)) {
    try {
      await getObjectStore().delete(String(asset.object_key));
      db.query("DELETE FROM webhook_event_assets WHERE id = ?").run(asset.id as string);
      deleted += 1;
    } catch (error) {
      console.error(`Could not delete expired webhook asset ${asset.object_key}`, error);
    }
  }
  return deleted;
}
