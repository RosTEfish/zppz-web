import { Elysia, t } from "elysia";
import { ApiError } from "../../core/errors.ts";
import { utcNowSqlite } from "../../core/time.ts";
import { allRows, getDb, transaction } from "../../db/client.ts";
import { requireUser } from "../../core/session.ts";
import { requireRolesBeforeValidation } from "../authGuard.ts";
import { assertSongPoolComplete } from "../../modules/draw/service.ts";
import { createEventWithDefaults } from "../../modules/events/defaults.ts";
import { can, getPhaseStatus } from "../../modules/events/phasePolicy.ts";
import { updatePhaseSchedule } from "../../modules/events/schedule.ts";
import { recordSources } from "../../modules/realtime/outbox.ts";
import { eventStreamResponse } from "../../modules/realtime/stream.ts";
import { drainStorageDeletions, enqueueStorageDeletion } from "../../modules/storage/chartStorage.ts";
import { PUBLIC_API_CACHE_CONTROL, currentEventId, eventRead, phaseSchedule, requireRoles } from "../helpers.ts";
import { ROTATE_CONFIRMATION } from "../../../../shared/contracts.ts";

// t.UnionEnum would fill in its first value when the field is missing.
const phaseName = t.Union([t.Literal("registration"), t.Literal("submission_1"), t.Literal("submission_2"), t.Literal("submission_buffer"), t.Literal("guess")]);

export function createEventsRoutes() {
  return new Elysia({ name: "events-routes" })
    .get("/api/v1/events", ({ request, query }) => eventStreamResponse(request, query.after == null ? null : Number(query.after)), {
      query: t.Object({ after: t.Optional(t.Numeric({ minimum: 0 })) }),
    })
    .get("/api/v1/events/current", ({ set }) => {
      set.headers["cache-control"] = PUBLIC_API_CACHE_CONTROL;
      const db = getDb();
      return eventRead(db, currentEventId(db));
    })
    .get("/api/v1/event/phases", ({ set }) => {
      set.headers["cache-control"] = PUBLIC_API_CACHE_CONTROL;
      return phaseSchedule(getDb());
    })
    .put("/api/v1/admin/events/current", async ({ request, body }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin"]);
      const eventId = currentEventId(db);
      transaction(db, () => {
        if (can(getPhaseStatus(db), "submission")) {
          assertSongPoolComplete(db, eventId, { participant: body.participant_song_limit, audience: body.audience_song_limit });
        }
        db.query("UPDATE events SET name = ?, updated_at = ? WHERE id = ?").run(body.name, utcNowSqlite(), eventId);
        db.query(
          `UPDATE event_settings SET participant_song_limit=?, audience_song_limit=?, draw_songs_per_participant=?, true_love_vote_limit_below_14=?, true_love_vote_limit_at_least_14=?, funny_vote_limit=?, announcement_text=?, updated_at=? WHERE event_id=?`,
        ).run(
          Number(body.participant_song_limit),
          Number(body.audience_song_limit),
          Number(body.draw_songs_per_participant),
          Number(body.true_love_vote_limit_below_14),
          Number(body.true_love_vote_limit_at_least_14),
          Number(body.funny_vote_limit),
          String(body.announcement_text ?? ""),
          utcNowSqlite(),
          eventId,
        );
        recordSources(db, "contest.updated", ["Event", "EventSetting"]);
      });
      return eventRead(db, eventId);
    }, {
      ...requireRolesBeforeValidation("admin"),
      body: t.Object({
        name: t.String({ minLength: 1, maxLength: 200 }),
        participant_song_limit: t.Integer({ minimum: 0, maximum: 50 }),
        audience_song_limit: t.Integer({ minimum: 0, maximum: 50 }),
        draw_songs_per_participant: t.Integer({ minimum: 1, maximum: 10 }),
        true_love_vote_limit_below_14: t.Integer({ minimum: 0, maximum: 50 }),
        true_love_vote_limit_at_least_14: t.Integer({ minimum: 0, maximum: 50 }),
        funny_vote_limit: t.Integer({ minimum: 0, maximum: 50 }),
        announcement_text: t.Optional(t.String()),
      }),
    })
    .post("/api/v1/admin/events/rotate", async ({ request, body }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin"]);
      if (body.confirmation !== ROTATE_CONFIRMATION) throw new ApiError(400, `请输入准确的确认词：${ROTATE_CONFIRMATION}`);
      const name = String(body.name ?? "").trim();
      const slug = String(body.slug ?? "").trim().toLowerCase();
      if (!name) throw new ApiError(400, "请输入新届名称");
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) throw new ApiError(400, "slug 只能包含小写字母、数字与连字符");
      if (db.query("SELECT id FROM events WHERE slug = ?").get(slug)) throw new ApiError(409, "该 slug 已被使用");
      const { archivedId, currentId, purged } = transaction(db, () => {
        const archivedId = currentEventId(db);
        const now = utcNowSqlite();
        const packages = allRows(db, "SELECT id, public_storage_path FROM submissions WHERE event_id = ? AND public_storage_path IS NOT NULL", archivedId);
        for (const row of packages) enqueueStorageDeletion(db, String(row.public_storage_path));
        db.query(
          "UPDATE submissions SET public_storage_path=NULL, public_file_size=NULL, public_package_status='purged', public_package_message='届已归档，公开包已删除' WHERE event_id = ? AND public_storage_path IS NOT NULL",
        ).run(archivedId);
        db.query("UPDATE events SET is_current = 0, updated_at = ? WHERE id = ?").run(now, archivedId);
        const currentId = createEventWithDefaults(db, { name, slug, now });
        recordSources(db, "contest.updated", ["Event", "EventSetting"]);
        return { archivedId, currentId, purged: packages.length };
      });
      await drainStorageDeletions(db);
      return {
        message: `已归档并开启「${name}」`,
        archived_event: eventRead(db, archivedId),
        current_event: eventRead(db, currentId),
        purged_public_packages: purged,
      };
    }, { ...requireRolesBeforeValidation("admin"), body: t.Object({ name: t.String({ minLength: 1, maxLength: 200 }), slug: t.String({ minLength: 1, maxLength: 120 }), confirmation: t.String({ minLength: 1, maxLength: 100 }) }) })
    .put("/api/v1/admin/event/phases", ({ request, body }) => {
      const db = getDb();
      requireRoles(requireUser(db, request), ["admin"]);
      updatePhaseSchedule(db, currentEventId(db), body);
      return phaseSchedule(db);
    }, {
      ...requireRolesBeforeValidation("admin"),
      body: t.Object({
        phase_mode: t.Optional(t.Union([t.Literal("auto"), t.Literal("manual")])),
        manual_phase: t.Optional(t.Union([phaseName, t.Null()])),
        phases: t.Array(t.Object({ phase: phaseName, starts_at: t.String(), ends_at: t.String() })),
      }),
    });
}
