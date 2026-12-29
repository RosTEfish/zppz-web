import { Elysia, t } from "elysia";
import { ApiError } from "../../core/errors.ts";
import { requireUser } from "../../core/session.ts";
import { getDb } from "../../db/client.ts";
import {
  activeIntegration,
  cancelSubscription,
  createIntegration,
  createTestDelivery,
  endpointPayload,
  integrationFromRequest,
  integrationPayload,
  retryFailedDeliveries,
  revokeIntegration,
  rotateIntegration,
  upsertEndpoint,
  webhookAssetResponse,
} from "../../modules/webhooks/service.ts";
import { requireIntegrationBeforeValidation, requireRolesBeforeValidation } from "../authGuard.ts";
import { requireRoles } from "../helpers.ts";
import { assetIdParam, integrationIdParam } from "../params.ts";

export function createWebhookRoutes() {
  return new Elysia({ name: "webhook-routes" })
    .get("/api/v1/admin/webhook-integrations", ({ request }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["owner"]);
      return (db.query("SELECT * FROM webhook_integrations ORDER BY created_at DESC").all() as Array<Record<string, unknown>>).map((row) => integrationPayload(db, row));
    })
    .post(
      "/api/v1/admin/webhook-integrations",
      ({ request, body, set }) => {
        const db = getDb();
        const owner = requireUser(db, request);
        requireRoles(owner, ["owner"]);
        const created = createIntegration(db, body.name, owner.id);
        set.status = 201;
        return { integration_id: created.integration.id, integration_token: created.token, webhook_secret: created.secret };
      },
      { ...requireRolesBeforeValidation("owner"), body: t.Object({ name: t.String({ minLength: 1, maxLength: 120 }) }) },
    )
    .post(
      "/api/v1/admin/webhook-integrations/:integration_id/rotate-credentials",
      ({ request, params }) => {
        const db = getDb();
        requireRoles(requireUser(db, request), ["owner"]);
        const integration = activeIntegration(db, params.integration_id);
        const rotated = rotateIntegration(db, integration);
        return { integration_id: integration.id, integration_token: rotated.token, webhook_secret: rotated.secret };
      },
      { ...requireRolesBeforeValidation("owner"), params: integrationIdParam },
    )
    .post(
      "/api/v1/admin/webhook-integrations/:integration_id/test",
      ({ request, params, set }) => {
        const db = getDb();
        requireRoles(requireUser(db, request), ["owner"]);
        const integration = activeIntegration(db, params.integration_id);
        set.status = 202;
        return { event_id: createTestDelivery(db, integration).id, status: "queued" };
      },
      { ...requireRolesBeforeValidation("owner"), params: integrationIdParam },
    )
    .post(
      "/api/v1/admin/webhook-integrations/:integration_id/retry-failed",
      ({ request, params }) => {
        const db = getDb();
        requireRoles(requireUser(db, request), ["owner"]);
        const integration = activeIntegration(db, params.integration_id);
        const retried = retryFailedDeliveries(db, integration);
        return { message: `Queued ${retried} failed deliveries`, retried };
      },
      { ...requireRolesBeforeValidation("owner"), params: integrationIdParam },
    )
    .delete(
      "/api/v1/admin/webhook-integrations/:integration_id",
      ({ request, params, set }) => {
        const db = getDb();
        requireRoles(requireUser(db, request), ["owner"]);
        revokeIntegration(db, activeIntegration(db, params.integration_id));
        set.status = 204;
      },
      { ...requireRolesBeforeValidation("owner"), params: integrationIdParam },
    )
    .put(
      "/api/v1/integrations/webhook-subscription",
      async ({ request, body }) => {
        const db = getDb();
        return endpointPayload(await upsertEndpoint(db, integrationFromRequest(request, db), body.callback_url, body.events, body.schema_version ?? 1));
      },
      {
        ...requireIntegrationBeforeValidation(),
        body: t.Object({
          callback_url: t.String({ minLength: 1, maxLength: 1000 }),
          events: t.Array(t.Union([t.Literal("chart.published"), t.Literal("chart.updated")]), { minItems: 1, maxItems: 2 }),
          schema_version: t.Optional(t.Literal(1)),
        }),
      },
    )
    .get("/api/v1/integrations/webhook-subscription", ({ request }) => {
      const db = getDb();
      const integration = integrationFromRequest(request, db);
      const endpoint = db.query("SELECT * FROM webhook_endpoints WHERE integration_id = ?").get(integration.id as string) as Record<string, unknown> | null;
      if (!endpoint || endpoint.status === "revoked") throw new ApiError(404, "Webhook subscription not found");
      return endpointPayload(endpoint);
    })
    .delete("/api/v1/integrations/webhook-subscription", ({ request, set }) => {
      cancelSubscription(getDb(), integrationFromRequest(request, getDb()));
      set.status = 204;
    })
    .post("/api/v1/integrations/webhook-subscription/test", ({ request, set }) => {
      const db = getDb();
      const integration = integrationFromRequest(request, db);
      set.status = 202;
      return { event_id: createTestDelivery(db, integration).id, status: "queued" };
    })
    .get(
      "/api/v1/integrations/webhook-assets/:asset_id",
      ({ params, query }) => webhookAssetResponse(getDb(), params.asset_id, query.endpoint, query.expires, query.signature),
      {
        params: assetIdParam,
        query: t.Object({ endpoint: t.String({ minLength: 32, maxLength: 32 }), expires: t.Numeric({ exclusiveMinimum: 0 }), signature: t.String({ minLength: 64, maxLength: 64 }) }),
      },
    );
}
