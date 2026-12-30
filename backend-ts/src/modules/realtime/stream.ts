import type { Database } from "bun:sqlite";
import { hasAdminAccess } from "../../core/roles.ts";
import { extractToken, optionalUser } from "../../core/session.ts";
import { utcIso } from "../../core/time.ts";
import { getDb } from "../../db/client.ts";

const TOPIC_RESOURCES: Record<string, string[]> = {
  "submission.job": ["submissions"],
  "contest.updated": ["contest", "guess", "draws", "swap", "submissions", "admin"],
  "draw.reveal": ["draws", "swap", "admin"],
  "guess.state": ["guess", "contest", "admin"],
  "swap.updated": ["swap", "draws"],
};
const REPLAY_SECONDS = 20;
const FETCH_LIMIT = 100;

function pollSeconds(): number {
  const value = Number(process.env.SSE_POLL_SECONDS ?? "0.5");
  return Number.isFinite(value) && value >= 0 ? value : 0.5;
}

function sseMaxPolls(): number | null {
  const raw = (process.env.SSE_MAX_POLLS ?? "").trim();
  if (!raw) return null;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) && value >= 1 ? value : null;
}

function keepaliveEvery(): number {
  const value = Number.parseInt(process.env.SSE_KEEPALIVE_EVERY ?? "30", 10);
  return Number.isFinite(value) && value >= 1 ? value : 30;
}

export function presentedCredentials(request: Request): boolean {
  return extractToken(request) != null;
}

export function snapshotViewer(request: Request): { presented: boolean; userId: number | null; isAdmin: boolean } {
  const presented = presentedCredentials(request);
  const user = optionalUser(getDb(), request);
  if (!user) return { presented, userId: null, isAdmin: false };
  return { presented, userId: user.id, isAdmin: hasAdminAccess(user) };
}

function liveCursor(db: Database): number {
  const cutoff = new Date(Date.now() - REPLAY_SECONDS * 1000).toISOString().replace("T", " ").replace("Z", "");
  const oldest = db.query("SELECT MIN(id) AS id FROM domain_events WHERE created_at >= ?").get(cutoff) as { id: number | null };
  if (oldest?.id) return oldest.id - 1;
  const newest = db.query("SELECT MAX(id) AS id FROM domain_events").get() as { id: number | null };
  return newest?.id ?? 0;
}

export function resolveCursor(after: number | null, lastEventId: string | null): number {
  if (after != null) return after;
  if (lastEventId) {
    const parsed = Number.parseInt(lastEventId, 10);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return liveCursor(getDb());
}

function principalVisible(event: Record<string, unknown>, userId: number | null, isAdmin: boolean): boolean {
  if (event.scope === "public") return true;
  if (userId == null) return false;
  if (event.scope === "authenticated") return true;
  if (event.scope === "user") return userId === event.subject_user_id || isAdmin;
  return false;
}

function formatSse(event: Record<string, unknown>): string {
  let payload: unknown = {};
  try {
    payload = JSON.parse(String(event.payload_json || "{}"));
  } catch {
    payload = {};
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) payload = {};
  const body = {
    id: event.id,
    topic: event.topic,
    scope: event.scope,
    subject_user_id: event.subject_user_id,
    resources: TOPIC_RESOURCES[String(event.topic)] ?? [],
    payload,
    created_at: utcIso(String(event.created_at)),
  };
  return `id: ${event.id}\nevent: ${event.topic}\ndata: ${JSON.stringify(body)}\n\n`;
}

type StreamSubscriber = {
  receiveRows: (rows: Array<Record<string, unknown>>) => void;
  beforePoll: () => boolean;
  afterPoll: () => void;
  fail: (error: unknown) => void;
};

/**
 * One poller for every open stream. Connections keep their own cursor,
 * visibility rules, keepalive cadence, and session checks; only the
 * domain_events query is shared.
 */
const subscribers = new Set<StreamSubscriber>();
let hubCursor = 0;
let hubTimer: ReturnType<typeof setTimeout> | null = null;
let hubPolling = false;

function maxEventId(db: Database): number {
  const row = db.query("SELECT MAX(id) AS id FROM domain_events").get() as { id: number | null };
  return row?.id ?? 0;
}

function scheduleHub(): void {
  if (hubTimer || hubPolling || subscribers.size === 0) return;
  hubTimer = setTimeout(() => {
    hubTimer = null;
    void runHubTick();
  }, pollSeconds() * 1000);
}

function stopHubIfIdle(): void {
  if (subscribers.size > 0) return;
  if (hubTimer) {
    clearTimeout(hubTimer);
    hubTimer = null;
  }
  hubCursor = 0;
}

async function runHubTick(): Promise<void> {
  if (hubPolling || subscribers.size === 0) return;
  hubPolling = true;
  try {
    const active: StreamSubscriber[] = [];
    for (const subscriber of [...subscribers]) {
      if (subscriber.beforePoll()) active.push(subscriber);
    }
    if (active.length) {
      try {
        const db = getDb();
        // Ids can restart after a reset; keep the shared cursor valid.
        const maximum = maxEventId(db);
        if (maximum < hubCursor) hubCursor = maximum;
        for (;;) {
          const rows = db.query("SELECT * FROM domain_events WHERE id > ? ORDER BY id ASC LIMIT ?").all(hubCursor, FETCH_LIMIT) as Array<Record<string, unknown>>;
          if (!rows.length) break;
          hubCursor = Math.max(hubCursor, Number(rows[rows.length - 1]!.id));
          for (const subscriber of [...active]) subscriber.receiveRows(rows);
          if (rows.length < FETCH_LIMIT) break;
        }
      } catch (error) {
        for (const subscriber of [...subscribers]) subscriber.fail(error);
        subscribers.clear();
        stopHubIfIdle();
        return;
      }
      for (const subscriber of [...active]) subscriber.afterPoll();
    }
  } finally {
    hubPolling = false;
    if (subscribers.size > 0) scheduleHub();
  }
}

function subscribeHub(subscriber: StreamSubscriber): void {
  const db = getDb();
  const maximum = maxEventId(db);
  if (maximum < hubCursor) hubCursor = maximum;
  subscribers.add(subscriber);
  scheduleHub();
}

function unsubscribeHub(subscriber: StreamSubscriber): void {
  subscribers.delete(subscriber);
  stopHubIfIdle();
}

const openStreams = new Set<AbortController>();

export function openStreamCount(): number {
  return openStreams.size;
}

/** End every stream so a stopping server is not held open by them. Browsers reconnect by themselves. */
export function closeEventStreams(): void {
  for (const stream of openStreams) stream.abort();
}

export function eventStreamResponse(request: Request, after: number | null): Response {
  const snapshot = snapshotViewer(request);
  if (snapshot.presented && snapshot.userId == null) {
    return new Response(JSON.stringify({ detail: "登录状态已过期" }), { status: 401, headers: { "content-type": "application/json" } });
  }
  let cursor = resolveCursor(after, request.headers.get("last-event-id"));
  let userId = snapshot.userId;
  let isAdmin = snapshot.isAdmin;
  const encoder = new TextEncoder();
  const closer = new AbortController();
  const { signal } = closer;
  let cancelled = false;
  let closed = false;
  let polls = 0;
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  let subscriber: StreamSubscriber | null = null;

  const enqueue = (text: string) => {
    if (closed || cancelled) return;
    try {
      controller?.enqueue(encoder.encode(text));
    } catch {
      closed = true;
    }
  };

  const finish = (closeStream = true) => {
    if (closed) return;
    closed = true;
    if (subscriber) unsubscribeHub(subscriber);
    subscriber = null;
    openStreams.delete(closer);
    if (closeStream && !cancelled) {
      try {
        controller?.close();
      } catch {
        // Already closed by the runtime.
      }
    }
  };

  const applyRows = (rows: Array<Record<string, unknown>>) => {
    for (const row of rows) {
      const id = Number(row.id);
      if (id <= cursor) continue;
      cursor = id;
      if (principalVisible(row, userId, isAdmin)) enqueue(formatSse(row));
    }
  };

  const pollStep = () => {
    polls += 1;
    if (polls % keepaliveEvery() === 0) enqueue(": keepalive\n\n");
    const limit = sseMaxPolls();
    if (limit != null && polls >= limit) {
      finish();
      return false;
    }
    return true;
  };

  request.signal.addEventListener("abort", () => closer.abort(), { once: true });
  signal.addEventListener("abort", () => finish(), { once: true });

  const stream = new ReadableStream<Uint8Array>({
    start(streamController) {
      controller = streamController;
      openStreams.add(closer);
      enqueue("retry: 5000\n\n");
      const db = getDb();
      try {
        // One-time replay from this connection's cursor before joining the shared poller.
        for (;;) {
          if (signal.aborted) return;
          const rows = db.query("SELECT * FROM domain_events WHERE id > ? ORDER BY id ASC LIMIT ?").all(cursor, FETCH_LIMIT) as Array<Record<string, unknown>>;
          applyRows(rows);
          if (rows.length < FETCH_LIMIT) break;
        }
      } catch (error) {
        try {
          streamController.error(error);
        } catch {
          // Stream already closed.
        }
        finish(false);
        return;
      }
      if (!pollStep()) return;
      if (closed || signal.aborted) return;
      subscriber = {
        receiveRows: applyRows,
        beforePoll: () => {
          if (closed) return false;
          if (snapshot.presented && polls > 0 && polls % keepaliveEvery() === 0) {
            const user = optionalUser(getDb(), request);
            if (!user) {
              finish();
              return false;
            }
            userId = user.id;
            isAdmin = hasAdminAccess(user);
          }
          return !closed;
        },
        afterPoll: () => {
          if (!closed) pollStep();
        },
        fail: (error) => {
          if (closed) return;
          closed = true;
          if (subscriber) unsubscribeHub(subscriber);
          subscriber = null;
          openStreams.delete(closer);
          try {
            controller?.error(error);
          } catch {
            // Stream already closed.
          }
        },
      };
      subscribeHub(subscriber);
    },
    cancel() {
      cancelled = true;
      finish(false);
      closer.abort();
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
      "Cache-Control": "no-cache",
      "X-Accel-Buffering": "no",
      "Content-Encoding": "identity",
    },
  });
}
