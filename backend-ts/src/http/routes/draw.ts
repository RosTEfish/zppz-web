import { Elysia } from "elysia";
import { requireUser } from "../../core/session.ts";
import { getDb } from "../../db/client.ts";
import { drawForUser, getDrawResults, runDraw, serializeDrawAssignment } from "../../modules/draw/service.ts";
import { getPhaseStatus } from "../../modules/events/phasePolicy.ts";
import { currentEventId, requireRoles } from "../helpers.ts";

export function createDrawRoutes() {
  return new Elysia({ name: "draw-routes" })
    .get("/api/v1/draw/results", ({ request }) => {
      const db = getDb();
      const user = requireUser(db, request);
      return getDrawResults(db, user.id).map((row) => serializeDrawAssignment(db, row, false));
    })
    .post("/api/v1/draw/me", () => {
      drawForUser();
    })
    .post("/api/v1/admin/draw", ({ request }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin"]);
      return runDraw(db, true).map((row) => serializeDrawAssignment(db, row, true));
    })
    .get("/api/v1/admin/draw/results", ({ request }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
      return getDrawResults(db).map((row) => serializeDrawAssignment(db, row, true));
    })
    .get("/api/v1/admin/draw/stats", ({ request }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin", "pool_editor"]);
      const rows = getDrawResults(db);
      const eventId = currentEventId(db);
      const hasSubmission = Boolean(db.query("SELECT id FROM submissions WHERE event_id = ? LIMIT 1").get(eventId) || db.query("SELECT id FROM j_track_submissions WHERE event_id = ? LIMIT 1").get(eventId));
      return {
        assignments: rows.length,
        assigned_users: new Set(rows.map((row) => row.assigned_to_id)).size,
        has_submission: hasSubmission,
        can_redraw: getPhaseStatus(db).active_phase === "submission_1" && !hasSubmission,
      };
    });
}
