import { createHash, createHmac, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, extname, resolve } from "node:path";
import type { Database } from "bun:sqlite";
import sharp from "sharp";
import { getSettings } from "../../core/config.ts";
import { ApiError } from "../../core/errors.ts";
import { hashToken } from "../../core/session.ts";
import { utcIso, utcNowSqlite } from "../../core/time.ts";
import { getDb } from "../../db/client.ts";
import { currentEventId } from "../../http/helpers.ts";
import { getObjectStore } from "../storage/objectStorage.ts";

const SUPPORTED_EVENTS = ["chart.published", "chart.updated"];
const DELIVERY_STATUSES = ["pending", "retrying", "delivering"];
const RETRY_DELAYS = [10, 30, 120, 600, 1800, 7200, 21600, 43200, 86400];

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
  let events: string[] = [];
  try {
    events = (JSON.parse(String(endpoint.subscribed_events_json || "[]")) as string[]).filter((item) => SUPPORTED_EVENTS.includes(item));
  } catch {
    events = [];
  }
  return {
    id: endpoint.id,
    callback_url: endpoint.callback_url,
    events,
    schema_version: endpoint.schema_version,
    status: endpoint.status,
    activated_at: endpoint.activated_at,
    verified_at: endpoint.verified_at,
    consecutive_failures: endpoint.consecutive_failures,
    last_success_at: endpoint.last_success_at,
    last_failure_at: endpoint.last_failure_at,
    last_error: endpoint.last_error,
  };
}

export function integrationPayload(db: Database, integration: Record<string, unknown>) {
  const endpoint = db.query("SELECT * FROM webhook_endpoints WHERE integration_id = ?").get(integration.id as string) as Record<string, unknown> | null;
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
    created_at: integration.created_at,
    endpoint: endpoint ? endpointPayload(endpoint) : null,
    deliveries: counts,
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

export function rotateIntegration(db: Database, integration: Record<string, unknown>) {
  const token = issueIntegrationToken();
  db.query("UPDATE webhook_integrations SET token_hash=?, token_prefix=?, secret_generation=secret_generation+1, updated_at=? WHERE id=?").run(
    hashToken(token),
    `${token.slice(0, 18)}…`,
    utcNowSqlite(),
    integration.id,
  );
  db.query("UPDATE webhook_endpoints SET status='pending', verified_at=NULL, last_error='Credentials rotated; registration verification required' WHERE integration_id=?").run(
    integration.id,
  );
  const fresh = db.query("SELECT * FROM webhook_integrations WHERE id = ?").get(integration.id as string) as Record<string, unknown>;
  return { token, secret: deriveWebhookSecret(fresh) };
}

export function upsertEndpoint(db: Database, integration: Record<string, unknown>, callbackUrl: string, events: string[], schemaVersion: number) {
  const now = utcNowSqlite();
  const existing = db.query("SELECT * FROM webhook_endpoints WHERE integration_id = ?").get(integration.id as string) as Record<string, unknown> | null;
  const filtered = events.filter((item) => SUPPORTED_EVENTS.includes(item));
  if (existing) {
    db.query("UPDATE webhook_endpoints SET callback_url=?, subscribed_events_json=?, schema_version=?, status='pending', updated_at=? WHERE id=?").run(
      callbackUrl,
      JSON.stringify(filtered),
      schemaVersion,
      now,
      existing.id,
    );
    return db.query("SELECT * FROM webhook_endpoints WHERE id = ?").get(existing.id as string) as Record<string, unknown>;
  }
  const id = crypto.randomUUID().replaceAll("-", "");
  db.query(
    `INSERT INTO webhook_endpoints (id, integration_id, callback_url, subscribed_events_json, schema_version, status, consecutive_failures, last_error, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'pending', 0, '', ?, ?)`,
  ).run(id, integration.id, callbackUrl, JSON.stringify(filtered), schemaVersion, now, now);
  return db.query("SELECT * FROM webhook_endpoints WHERE id = ?").get(id) as Record<string, unknown>;
}

export function cancelSubscription(db: Database, integration: Record<string, unknown>) {
  const endpoint = db.query("SELECT * FROM webhook_endpoints WHERE integration_id = ?").get(integration.id as string) as Record<string, unknown> | null;
  if (!endpoint) return;
  db.query("UPDATE webhook_endpoints SET status='revoked', updated_at=? WHERE id=?").run(utcNowSqlite(), endpoint.id);
  db.query("UPDATE webhook_deliveries SET status='cancelled', lease_until=NULL, next_attempt_at=NULL WHERE endpoint_id=? AND status IN ('pending','retrying','delivering')").run(
    endpoint.id,
  );
}

export function createTestDelivery(db: Database, integration: Record<string, unknown>) {
  const endpoint = db.query("SELECT * FROM webhook_endpoints WHERE integration_id = ?").get(integration.id as string) as Record<string, unknown> | null;
  if (!endpoint || !["active", "failing"].includes(String(endpoint.status))) throw new ApiError(409, "Webhook endpoint is not active");
  if (integration.last_test_at) {
    const last = Date.parse(String(integration.last_test_at).replace(" ", "T") + "Z");
    if (Date.now() - last < 60_000) throw new ApiError(429, "A test event can be sent once per minute");
  }
  const eventId = currentEventId(db);
  const event = db.query("SELECT * FROM events WHERE id = ?").get(eventId) as Record<string, unknown>;
  const id = crypto.randomUUID().replaceAll("-", "");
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
  db.query(
    "INSERT INTO webhook_events (id, event_id, event_type, source_type, source_id, revision, payload_json, created_at, updated_at) VALUES (?, ?, 'webhook.test', 'test', ?, 1, ?, ?, ?)",
  ).run(id, eventId, -Math.floor(Math.random() * 2_000_000_000) - 1, JSON.stringify(payload), now, now);
  db.query(
    "INSERT INTO webhook_deliveries (webhook_event_id, endpoint_id, status, attempts, next_attempt_at, last_error, created_at, updated_at) VALUES (?, ?, 'pending', 0, ?, '', ?, ?)",
  ).run(id, endpoint.id, now, now, now);
  db.query("UPDATE webhook_integrations SET last_test_at=?, updated_at=? WHERE id=?").run(now, now, integration.id);
  return { id };
}

export function retryFailedDeliveries(db: Database, integration: Record<string, unknown>): number {
  const endpoint = db.query("SELECT * FROM webhook_endpoints WHERE integration_id = ?").get(integration.id as string) as Record<string, unknown> | null;
  if (!endpoint) return 0;
  const result = db
    .query("UPDATE webhook_deliveries SET status='pending', next_attempt_at=?, updated_at=? WHERE endpoint_id=? AND status='failed'")
    .run(utcNowSqlite(), utcNowSqlite(), endpoint.id);
  return Number(result.changes ?? 0);
}

export function validateAssetSignature(assetId: string, endpointId: string, expires: number, signature: string): void {
  if (expires < Math.floor(Date.now() / 1000)) throw new ApiError(403, "Cover URL has expired");
  const expected = createHmac("sha256", getSettings().webhookSigningMasterKey).update(`${assetId}:${endpointId}:${expires}`).digest("hex");
  if (expected !== signature) throw new ApiError(403, "Invalid cover URL signature");
}

export async function processNextDelivery(): Promise<boolean> {
  const db = getDb();
  const now = utcNowSqlite();
  const candidate = db
    .query(
      `SELECT webhook_deliveries.id FROM webhook_deliveries
       JOIN webhook_endpoints ON webhook_endpoints.id = webhook_deliveries.endpoint_id
       JOIN webhook_integrations ON webhook_integrations.id = webhook_endpoints.integration_id
       WHERE webhook_integrations.is_active = 1 AND webhook_endpoints.status IN ('active','failing')
         AND ((webhook_deliveries.status IN ('pending','retrying') AND (webhook_deliveries.next_attempt_at IS NULL OR webhook_deliveries.next_attempt_at <= ?))
           OR (webhook_deliveries.status = 'delivering' AND webhook_deliveries.lease_until < ?))
       ORDER BY webhook_deliveries.created_at ASC LIMIT 1`,
    )
    .get(now, now) as { id: number } | null;
  if (!candidate) return false;
  db.query("UPDATE webhook_deliveries SET status='delivering', attempts=attempts+1, lease_until=?, updated_at=? WHERE id=?").run(
    new Date(Date.now() + 60_000).toISOString().replace("T", " ").replace("Z", ""),
    now,
    candidate.id,
  );
  await processDelivery(candidate.id);
  return true;
}

async function processDelivery(deliveryId: number): Promise<void> {
  const db = getDb();
  const delivery = db.query("SELECT * FROM webhook_deliveries WHERE id = ?").get(deliveryId) as Record<string, unknown> | null;
  if (!delivery || delivery.status !== "delivering") return;
  const endpoint = db.query("SELECT * FROM webhook_endpoints WHERE id = ?").get(delivery.endpoint_id as string) as Record<string, unknown> | null;
  const event = db.query("SELECT * FROM webhook_events WHERE id = ?").get(delivery.webhook_event_id as string) as Record<string, unknown> | null;
  const integration = endpoint
    ? (db.query("SELECT * FROM webhook_integrations WHERE id = ?").get(endpoint.integration_id as string) as Record<string, unknown> | null)
    : null;
  if (!endpoint || !event || !integration || !integration.is_active) {
    db.query("UPDATE webhook_deliveries SET status='cancelled', lease_until=NULL WHERE id=?").run(deliveryId);
    return;
  }
  let error = "";
  let responseStatus: number | null = null;
  try {
    const body = Buffer.from(JSON.stringify(deliveryPayload(db, event, String(endpoint.id))));
    const timestamp = Math.floor(Date.now() / 1000);
    const secret = deriveWebhookSecret(integration);
    const response = await fetch(String(endpoint.callback_url), {
      method: "POST",
      redirect: "manual",
      body,
      headers: {
        "content-type": "application/json",
        "X-ZPPZ-Timestamp": String(timestamp),
        "X-ZPPZ-Signature": signPayload(secret, timestamp, body),
        "X-ZPPZ-Event-Id": String(event.id),
      },
      signal: AbortSignal.timeout(10_000),
    });
    responseStatus = response.status;
    if (response.status < 200 || response.status >= 300) error = `Webhook returned HTTP ${response.status}`;
  } catch (exc) {
    error = exc instanceof Error ? exc.message : String(exc);
  }
  const stored = utcNowSqlite();
  if (!error) {
    db.query("UPDATE webhook_deliveries SET status='delivered', delivered_at=?, next_attempt_at=NULL, lease_until=NULL, response_status=?, last_error='', updated_at=? WHERE id=?").run(
      stored,
      responseStatus,
      stored,
      deliveryId,
    );
    db.query("UPDATE webhook_endpoints SET status='active', consecutive_failures=0, last_success_at=?, last_error='', updated_at=? WHERE id=?").run(
      stored,
      stored,
      endpoint.id,
    );
  } else {
    const attempts = Number(delivery.attempts);
    const delay = RETRY_DELAYS[Math.min(Math.max(attempts - 1, 0), RETRY_DELAYS.length - 1)]!;
    db.query("UPDATE webhook_deliveries SET status='retrying', next_attempt_at=?, lease_until=NULL, response_status=?, last_error=?, updated_at=? WHERE id=?").run(
      new Date(Date.now() + delay * 1000).toISOString().replace("T", " ").replace("Z", ""),
      responseStatus,
      error.slice(0, 500),
      stored,
      deliveryId,
    );
    db.query("UPDATE webhook_endpoints SET consecutive_failures=consecutive_failures+1, last_failure_at=?, last_error=?, updated_at=? WHERE id=?").run(
      stored,
      error.slice(0, 500),
      stored,
      endpoint.id,
    );
  }
}

export async function materializePublicationEvents(): Promise<number> {
  const db = getDb();
  const eventId = currentEventId(db);
  const event = db.query("SELECT * FROM events WHERE id = ?").get(eventId) as Record<string, unknown>;
  const publicOnly = !["submission_buffer", "guess"].includes(String((db.query("SELECT manual_phase, phase_mode FROM event_settings WHERE event_id = ?").get(eventId) as { manual_phase: string | null; phase_mode: string } | null)?.manual_phase ?? ""));
  const charts = db.query("SELECT * FROM guess_charts WHERE event_id = ? ORDER BY id").all(eventId) as Array<Record<string, unknown>>;
  const visible = charts.filter((chart) => !publicOnly || ["admin", "j", "exhibition"].includes(String(chart.source_submission_type)) || true);
  const grouped = new Map<string, Array<Record<string, unknown>>>();
  for (const chart of visible) {
    const key = `${chart.source_submission_type}:${chart.source_submission_id ?? chart.id}`;
    grouped.set(key, [...(grouped.get(key) ?? []), chart]);
  }
  let created = 0;
  const now = utcNowSqlite();
  for (const rows of grouped.values()) {
    const first = rows[0]!;
    const sourceType = String(first.source_submission_type);
    const sourceId = Number(first.source_submission_id ?? first.id);
    const chartSet = {
      title: first.title,
      artist: first.author,
      track: first.lane,
      is_self_selected: Boolean(first.is_self_selected),
      levels: rows.map((row) => ({ chart_id: row.id, slot: row.source_level_slot, level: row.level, designer: row.designer })),
      page_url: `${getSettings().publicBaseUrl}/guess`,
    };
    const fingerprint = createHash("sha256")
      .update(JSON.stringify({ title: first.title, artist: first.author, track: first.lane, is_self_selected: Boolean(first.is_self_selected), levels: chartSet.levels.map((item) => ({ slot: item.slot, level: item.level, designer: item.designer })), source_version: String(first.storage_path ?? "") }))
      .digest("hex");
    const state = db.query("SELECT * FROM chart_publication_states WHERE event_id = ? AND source_type = ? AND source_id = ?").get(eventId, sourceType, sourceId) as Record<string, unknown> | null;
    if (state && state.fingerprint === fingerprint) continue;
    const revision = state ? Number(state.revision) + 1 : 1;
    const eventType = state ? "chart.updated" : "chart.published";
    const eventUid = crypto.randomUUID().replaceAll("-", "");
    const payload = {
      schema_version: 1,
      event_id: eventUid,
      event_type: eventType,
      occurred_at: new Date().toISOString(),
      competition: { id: event.id, slug: event.slug, name: event.name },
      source: { type: sourceType, id: sourceId, revision },
      chart_set: chartSet,
      changes: null,
    };
    db.query(
      "INSERT INTO webhook_events (id, event_id, event_type, source_type, source_id, revision, payload_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(eventUid, eventId, eventType, sourceType, sourceId, revision, JSON.stringify(payload), now, now);
    await snapshotCover(db, eventUid, String(first.cover_path ?? ""));
    if (state) {
      db.query("UPDATE chart_publication_states SET revision=?, fingerprint=?, source_version=?, snapshot_json=?, last_published_at=?, updated_at=? WHERE id=?").run(
        revision,
        fingerprint,
        String(first.storage_path ?? ""),
        JSON.stringify(chartSet),
        now,
        now,
        state.id,
      );
    } else {
      db.query(
        "INSERT INTO chart_publication_states (event_id, source_type, source_id, revision, fingerprint, source_version, snapshot_json, first_published_at, last_published_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(eventId, sourceType, sourceId, revision, fingerprint, String(first.storage_path ?? ""), JSON.stringify(chartSet), now, now, now, now);
    }
    const endpoints = db
      .query(
        "SELECT webhook_endpoints.* FROM webhook_endpoints JOIN webhook_integrations ON webhook_integrations.id = webhook_endpoints.integration_id WHERE webhook_integrations.is_active = 1 AND webhook_endpoints.activated_at IS NOT NULL AND webhook_endpoints.status != 'revoked'",
      )
      .all() as Array<Record<string, unknown>>;
    for (const endpoint of endpoints) {
      let events: string[] = [];
      try {
        events = JSON.parse(String(endpoint.subscribed_events_json || "[]")) as string[];
      } catch {
        events = [];
      }
      if (!events.includes(eventType)) continue;
      db.query(
        "INSERT OR IGNORE INTO webhook_deliveries (webhook_event_id, endpoint_id, status, attempts, next_attempt_at, last_error, created_at, updated_at) VALUES (?, ?, 'pending', 0, ?, '', ?, ?)",
      ).run(eventUid, endpoint.id, now, now, now);
    }
    created += 1;
  }
  db.query("UPDATE webhook_system_states SET last_publication_scan_at = ?, updated_at = ? WHERE id = 1").run(now, now);
  return created;
}

async function snapshotCover(db: Database, webhookEventId: string, coverPath: string): Promise<void> {
  if (!coverPath) return;
  const source = resolve(getSettings().assetsDir, "guess-covers", basename(coverPath));
  if (!existsSync(source)) return;
  const bytes = readFileSync(source);
  const image = sharp(bytes);
  const meta = await image.metadata();
  const suffix = extname(source).toLowerCase() || ".bin";
  const contentType = meta.format === "jpeg" ? "image/jpeg" : meta.format === "png" ? "image/png" : meta.format === "webp" ? "image/webp" : "application/octet-stream";
  const assetId = crypto.randomUUID().replaceAll("-", "");
  const objectKey = `webhook-events/${webhookEventId}/cover${suffix}`;
  await getObjectStore().putBytes(objectKey, bytes, contentType);
  const now = utcNowSqlite();
  db.query(
    "INSERT INTO webhook_event_assets (id, webhook_event_id, object_key, content_type, width, height, size_bytes, sha256, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(assetId, webhookEventId, objectKey, contentType, meta.width ?? 0, meta.height ?? 0, bytes.length, createHash("sha256").update(bytes).digest("hex"), now, now);
}

function deliveryPayload(db: Database, event: Record<string, unknown>, endpointId: string) {
  const payload = JSON.parse(String(event.payload_json)) as Record<string, unknown>;
  const asset = db.query("SELECT * FROM webhook_event_assets WHERE webhook_event_id = ?").get(event.id as string) as Record<string, unknown> | null;
  const chartSet = (payload.chart_set && typeof payload.chart_set === "object" ? payload.chart_set : {}) as Record<string, unknown>;
  if (!asset) {
    chartSet.cover = null;
  } else {
    const expires = Math.floor(Date.now() / 1000) + getSettings().webhookAssetUrlTtlSeconds;
    const signature = createHmac("sha256", getSettings().webhookSigningMasterKey).update(`${asset.id}:${endpointId}:${expires}`).digest("hex");
    chartSet.cover = {
      url: `${getSettings().publicBaseUrl}${getSettings().apiPrefix}/integrations/webhook-assets/${asset.id}?endpoint=${endpointId}&expires=${expires}&signature=${signature}`,
      content_type: asset.content_type,
      width: asset.width,
      height: asset.height,
      size_bytes: asset.size_bytes,
      sha256: asset.sha256,
      expires_at: utcIso(new Date(expires * 1000)),
    };
  }
  payload.chart_set = chartSet;
  return payload;
}

export function cleanupExpiredAssets(): number {
  const db = getDb();
  const cutoff = new Date(Date.now() - getSettings().webhookAssetRetentionDays * 86400_000).toISOString().replace("T", " ").replace("Z", "");
  const assets = db.query("SELECT * FROM webhook_event_assets WHERE created_at < ? LIMIT 100").all(cutoff) as Array<Record<string, unknown>>;
  for (const asset of assets) db.query("DELETE FROM webhook_event_assets WHERE id = ?").run(asset.id);
  return assets.length;
}

void createHash;
