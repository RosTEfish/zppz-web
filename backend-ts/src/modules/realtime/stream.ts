import { setTimeout as sleep } from "node:timers/promises";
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
  request.signal.addEventListener("abort", () => closer.abort(), { once: true });

  async function pump(controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> {
    controller.enqueue(encoder.encode("retry: 5000\n\n"));
    let polls = 0;
    const limit = sseMaxPolls();
    while (!signal.aborted) {
      if (snapshot.presented && polls > 0 && polls % keepaliveEvery() === 0) {
        const user = optionalUser(getDb(), request);
        if (!user) return;
        userId = user.id;
        isAdmin = hasAdminAccess(user);
      }
      const rows = getDb()
        .query("SELECT * FROM domain_events WHERE id > ? ORDER BY id ASC LIMIT ?")
        .all(cursor, FETCH_LIMIT) as Array<Record<string, unknown>>;
      for (const row of rows) {
        cursor = Number(row.id);
        if (principalVisible(row, userId, isAdmin)) controller.enqueue(encoder.encode(formatSse(row)));
      }
      if (rows.length >= FETCH_LIMIT) continue;
      polls += 1;
      if (polls % keepaliveEvery() === 0) controller.enqueue(encoder.encode(": keepalive\n\n"));
      if (limit != null && polls >= limit) return;
      await sleep(pollSeconds() * 1000, undefined, { signal });
    }
  }

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      openStreams.add(closer);
      try {
        await pump(controller);
      } catch (error) {
        if (!signal.aborted) throw error;
      } finally {
        openStreams.delete(closer);
      }
      if (!cancelled) controller.close();
    },
    cancel() {
      cancelled = true;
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
