import type { Database } from "bun:sqlite";
import { getPhaseStatus } from "../events/phasePolicy.ts";

type Counts = Record<string, number>;
export type ContestSignals = { stage: string; submissionJobs: Counts; webhookDeliveries: Counts; webhookEndpointsFailing: number };

const responses = { submission: { "5xx": 0, other: 0 }, vote: { "5xx": 0, other: 0 } };

export function resetResponseCounts(): void {
  for (const counts of Object.values(responses)) counts["5xx"] = counts.other = 0;
}

/** Count responses of the two paths a contest depends on, since this process started. */
export function recordResponse(path: string, status: number): void {
  const area = /^\/api\/v1\/(?:admin\/)?submissions/.test(path) ? "submission" : /^\/api\/v1\/guess-game\/vote(?:\/|$)/.test(path) ? "vote" : null;
  if (area) responses[area][status >= 500 ? "5xx" : "other"] += 1;
}

function countByStatus(db: Database, statuses: string[], source: string): Counts {
  const counts: Counts = Object.fromEntries(statuses.map((status) => [status, 0]));
  for (const row of db.query(`SELECT status, COUNT(*) AS n FROM ${source} GROUP BY status`).all() as Array<{ status: string; n: number }>) {
    if (row.status in counts) counts[row.status] = row.n;
  }
  return counts;
}

export function collectContestSignals(db: Database): ContestSignals {
  let stage = "unknown";
  try {
    stage = getPhaseStatus(db).active_phase ?? "none";
  } catch {
    console.warn("contest stage lookup failed");
  }
  return {
    stage,
    submissionJobs: countByStatus(db, ["queued", "processing", "failed"], "submission_processing_jobs WHERE superseded_at IS NULL"),
    webhookDeliveries: countByStatus(db, ["pending", "retrying", "delivering", "failed"], "webhook_deliveries"),
    webhookEndpointsFailing: (db.query("SELECT COUNT(*) AS n FROM webhook_endpoints WHERE status = 'failing'").get() as { n: number }).n,
  };
}

/** One JSON line for log-based alerts. It is a warning while something has failed. */
export function emitContestSignals(db: Database): void {
  const { stage, submissionJobs, webhookDeliveries, webhookEndpointsFailing } = collectContestSignals(db);
  const failing = submissionJobs.failed! > 0 || webhookDeliveries.failed! > 0 || webhookEndpointsFailing > 0;
  const line = JSON.stringify({ event: "contest_signals", stage, submission_jobs: submissionJobs, webhook_deliveries: webhookDeliveries, webhook_endpoints_failing: webhookEndpointsFailing });
  console[failing ? "warn" : "info"](`${failing ? "WARNING" : "INFO"} contest_signals ${line}`);
}

export function metricsText(db: Database): string {
  const signals = collectContestSignals(db);
  const samples = (name: string, label: string, counts: Counts) => Object.entries(counts).map(([value, count]) => `${name}{${label}="${value}"} ${count}`);
  return [
    "# HELP zppz_submission_jobs Submission processing jobs still needing attention. queued is waiting and processing is claimed by a worker.",
    "# TYPE zppz_submission_jobs gauge",
    ...samples("zppz_submission_jobs", "status", signals.submissionJobs),
    "# HELP zppz_webhook_deliveries Webhook delivery backlog and terminal failures. delivering is claimed by the webhook worker.",
    "# TYPE zppz_webhook_deliveries gauge",
    ...samples("zppz_webhook_deliveries", "status", signals.webhookDeliveries),
    "# HELP zppz_webhook_endpoints Webhook endpoints currently marked failing.",
    "# TYPE zppz_webhook_endpoints gauge",
    ...samples("zppz_webhook_endpoints", "status", { failing: signals.webhookEndpointsFailing }),
    "# HELP zppz_contest_stage Active contest phase. The sample for the current phase is 1.",
    "# TYPE zppz_contest_stage gauge",
    ...samples("zppz_contest_stage", "stage", { [signals.stage]: 1 }),
    "# HELP zppz_http_responses_total Contest path responses since this process started. status_class is 5xx or other.",
    "# TYPE zppz_http_responses_total counter",
    ...Object.entries(responses).flatMap(([area, counts]) => samples("zppz_http_responses_total", `area="${area}",status_class`, counts)),
    "",
  ].join("\n");
}
