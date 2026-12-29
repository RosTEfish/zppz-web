import { getDb } from "../db/client.ts";
import { requireCurrentSession, requireUser } from "../core/session.ts";
import { integrationFromRequest } from "../modules/webhooks/service.ts";
import { requireRoles } from "./helpers.ts";

type GuardContext = { request: Request };
type GuardHook = { transform: (context: GuardContext) => void };

/**
 * FastAPI resolves Depends(...) before validating path, query, and body parameters.
 * Route-level Elysia validation runs after `transform`, so these hooks run the same
 * authentication and role checks before validation to keep 401/403 status codes first.
 */
export function requireUserBeforeValidation(): GuardHook {
  return {
    transform: ({ request }) => {
      requireUser(getDb(), request);
    },
  };
}

export function requireCurrentSessionBeforeValidation(): GuardHook {
  return {
    transform: ({ request }) => {
      requireCurrentSession(getDb(), request);
    },
  };
}

export function requireRolesBeforeValidation(...roles: string[]): GuardHook {
  return {
    transform: ({ request }) => {
      requireRoles(requireUser(getDb(), request), roles);
    },
  };
}

export function requireIntegrationBeforeValidation(): GuardHook {
  return {
    transform: ({ request }) => {
      integrationFromRequest(request, getDb());
    },
  };
}
