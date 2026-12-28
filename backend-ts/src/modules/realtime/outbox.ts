import type { Database } from "bun:sqlite";
import { utcNowSqlite } from "../../core/time.ts";

const TOPIC_SCOPE: Record<string, string> = {
  "submission.job": "user",
  "contest.updated": "public",
  "draw.reveal": "authenticated",
  "guess.state": "public",
  "swap.updated": "authenticated",
};

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, sortKeys(item)]),
  );
}

export function recordDomainEvent(
  db: Database,
  topic: string,
  payload: Record<string, unknown> = {},
  subjectUserId: number | null = null,
): void {
  const scope = TOPIC_SCOPE[topic] ?? "public";
  db.query(
    "INSERT INTO domain_events (topic, scope, subject_user_id, payload_json, created_at) VALUES (?, ?, ?, ?, ?)",
  ).run(topic, scope, subjectUserId, JSON.stringify(sortKeys(payload)), utcNowSqlite());
}

export function recordSources(db: Database, topic: string, sources: string[]): void {
  recordDomainEvent(db, topic, { sources });
}

const RETENTION_ROWS = 2000;

/** Keep the newest events. A client whose cursor is older than that refetches on reconnect. */
export function pruneDomainEvents(db: Database, keep = RETENTION_ROWS): number {
  return db.query("DELETE FROM domain_events WHERE id <= (SELECT MAX(id) FROM domain_events) - ?").run(keep).changes;
}

export function recordJobEvent(
  db: Database,
  job: { id: unknown; status: unknown; stage: unknown; user_id: unknown },
): void {
  recordDomainEvent(
    db,
    "submission.job",
    { jobs: [{ id: String(job.id), stage: String(job.stage), status: String(job.status) }] },
    Number(job.user_id),
  );
}
