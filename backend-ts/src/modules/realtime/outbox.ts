import type { Database } from "bun:sqlite";
import { utcNowSqlite } from "../../core/time.ts";

const TOPIC_SCOPE: Record<string, string> = {
  "submission.job": "user",
  "contest.updated": "public",
  "draw.reveal": "authenticated",
  "guess.state": "public",
  "swap.updated": "authenticated",
};

export function recordDomainEvent(
  db: Database,
  topic: string,
  payload: Record<string, unknown> = {},
  subjectUserId: number | null = null,
): void {
  const scope = TOPIC_SCOPE[topic] ?? "public";
  db.query(
    "INSERT INTO domain_events (topic, scope, subject_user_id, payload_json, created_at) VALUES (?, ?, ?, ?, ?)",
  ).run(topic, scope, subjectUserId, JSON.stringify(payload), utcNowSqlite());
}
