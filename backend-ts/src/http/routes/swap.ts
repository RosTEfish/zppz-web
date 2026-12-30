import { Elysia, t } from "elysia";
import { ApiError } from "../../core/errors.ts";
import { requireUser } from "../../core/session.ts";
import { getDb } from "../../db/client.ts";
import { mySwapPayload, rollForUser, swapAudit } from "../../modules/swap/service.ts";
import { requireRolesBeforeValidation, requireUserBeforeValidation } from "../authGuard.ts";
import { requireRoles } from "../helpers.ts";
import { requestIdParam } from "../params.ts";

function gone(): never {
  throw new ApiError(410, "旧式换曲申请已取消，请使用 Stage2 即时换曲");
}

export function createSwapRoutes() {
  return new Elysia({ name: "swap-routes" })
    .get("/api/v1/swap/me", ({ request }) => mySwapPayload(getDb(), requireUser(getDb(), request)))
    .post(
      "/api/v1/swap/me/roll",
      ({ request, body }) => {
        const db = getDb();
        const user = requireUser(db, request);
        return rollForUser(db, user, body.assignment_ids, body.mode);
      },
      { ...requireUserBeforeValidation(), body: t.Object({ assignment_ids: t.Array(t.Numeric(), { minItems: 1 }), mode: t.Optional(t.Union([t.Literal("return_and_draw"), t.Literal("return_only")])) }) },
    )
    // Legacy pre-Stage2 endpoints stay as 410: Python still exposes them and
    // old browser clients/tests expect the actionable error during rollback.
    .put("/api/v1/swap/me", () => gone())
    .delete("/api/v1/swap/me", () => gone())
    .get("/api/v1/admin/swap/audit", ({ request }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
      return swapAudit(db);
    })
    // Legacy admin swap mutations also stay 410 for old clients/rollback.
    .post("/api/v1/admin/swap/finalize", ({ request }) => {
      requireRoles(requireUser(getDb(), request), ["admin"]);
      gone();
    })
    .post("/api/v1/admin/swap/validate", ({ request }) => {
      requireRoles(requireUser(getDb(), request), ["admin"]);
      gone();
    })
    .post(
      "/api/v1/admin/swap/requests/:request_id/reject",
      ({ request }) => {
        requireRoles(requireUser(getDb(), request), ["admin"]);
        gone();
      },
      { ...requireRolesBeforeValidation("admin"), params: requestIdParam },
    );
}
