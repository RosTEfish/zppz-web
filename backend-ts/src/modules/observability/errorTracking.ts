import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type * as SentrySdk from "@sentry/bun";
import type { ErrorEvent } from "@sentry/bun";
import { getSettings, repoRoot } from "../../core/config.ts";
import { optionalUser } from "../../core/session.ts";
import { getDb } from "../../db/client.ts";
import { getPhaseStatus } from "../events/phasePolicy.ts";

const SENSITIVE_KEY = /password|secret|token|dsn|authorization|cookie|api_key|access_key|session/i;
const SECRET_ASSIGNMENT = /(token|password|secret|dsn|authorization|api_key|access_key|session)=([^&\s]+)/gi;
const FLUSH_TIMEOUT_MS = 2000;

let sentry: typeof SentrySdk | null = null;

function scrub(value: unknown, key = ""): unknown {
  if (key !== "id" && SENSITIVE_KEY.test(key)) return "[redacted]";
  if (typeof value === "string") return value.replace(SECRET_ASSIGNMENT, "$1=[redacted]");
  if (Array.isArray(value)) return value.map((item) => scrub(item));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, scrub(item, name)]));
  return value;
}

/** Remove credentials, query strings and personal data before an event leaves the process. */
export function scrubEvent(event: ErrorEvent): ErrorEvent | null {
  try {
    // The metadata is SDK state, holds circular references and is never sent.
    const { sdkProcessingMetadata, request, user, ...rest } = event;
    const cleaned = scrub(rest) as ErrorEvent;
    if (request) {
      const headers = scrub(request.headers) as Record<string, string> | undefined;
      cleaned.request = { method: request.method, url: request.url?.split("?", 1)[0], ...(headers ? { headers } : {}) };
    }
    if (user) cleaned.user = user.id === undefined ? {} : { id: user.id };
    return { ...cleaned, sdkProcessingMetadata };
  } catch {
    console.warn("Sentry event scrubber failed; the event was dropped");
    return null;
  }
}

function releaseName(): string | undefined {
  const configured = getSettings().sentryRelease;
  if (configured) return configured;
  try {
    const revision = readFileSync(resolve(repoRoot(), "REVISION"), "utf8").trim();
    return /^[0-9a-f]{7,64}$/i.test(revision) ? revision : undefined;
  } catch {
    return undefined;
  }
}

/** Enable Sentry when SENTRY_DSN is set. The SDK is not even loaded otherwise. */
export async function initErrorTracking(options: { captureLoggedErrors?: boolean } = {}): Promise<boolean> {
  const { sentryDsn, sentryEnvironment } = getSettings();
  if (!sentryDsn) return false;
  try {
    const sdk = await import("@sentry/bun");
    const client = sdk.initWithoutDefaultIntegrations({
      dsn: sentryDsn,
      environment: sentryEnvironment || undefined,
      release: releaseName(),
      dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false },
      enableRuntimeChannelInjection: false,
      beforeSend: scrubEvent,
      integrations: [
        sdk.linkedErrorsIntegration(),
        sdk.contextLinesIntegration(),
        sdk.onUncaughtExceptionIntegration(),
        // The default mode would keep a process alive that Bun stops without Sentry.
        sdk.onUnhandledRejectionIntegration({ mode: "strict" }),
        ...(options.captureLoggedErrors ? [sdk.captureConsoleIntegration({ levels: ["error"] })] : []),
      ],
    });
    // An unusable DSN gives a client without one.
    if (!client?.getDsn()) throw new Error("the DSN is not valid");
    sentry = sdk;
    return true;
  } catch {
    console.warn("Sentry initialization failed; error tracking stays disabled");
    return false;
  }
}

/** Send what is still queued. Call before a process ends on purpose. */
export async function closeErrorTracking(): Promise<void> {
  const active = sentry;
  sentry = null;
  await active?.close(FLUSH_TIMEOUT_MS);
}

/** Report a failed request with its route, the contest stage and the numeric user id. */
export function reportRequestError(request: Request, route: string, failure: { error: unknown } | { status: number }): void {
  if (!sentry) return;
  let stage = "unknown";
  let userId: number | undefined;
  try {
    const db = getDb();
    userId = optionalUser(db, request)?.id;
    stage = getPhaseStatus(db).active_phase ?? "none";
  } catch {
    console.warn("error tracking context lookup failed");
  }
  const sdk = sentry;
  sdk.withScope((scope) => {
    scope.setTags({ route, stage });
    if (userId !== undefined) scope.setUser({ id: String(userId) });
    if ("error" in failure) sdk.captureException(failure.error);
    else sdk.captureMessage(`HTTP ${failure.status} ${route}`, "error");
  });
}
