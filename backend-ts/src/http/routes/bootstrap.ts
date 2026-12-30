import { Elysia } from "elysia";
import { optionalUser } from "../../core/session.ts";
import { userPayload } from "../../core/roles.ts";
import { getDb } from "../../db/client.ts";
import { ANONYMOUS_BOOTSTRAP_CACHE_CONTROL, PUBLIC_API_CACHE_CONTROL, currentEventId, eventRead, guessAvailability, phaseSchedule } from "../helpers.ts";
import { listBackgrounds } from "./support.ts";

export function createBootstrapRoutes() {
  return new Elysia({ name: "bootstrap-routes" })
    .get("/api/v1/bootstrap", ({ request, set }) => {
      const db = getDb();
      const user = optionalUser(db, request);
      set.headers.vary = "Cookie";
      set.headers["cache-control"] = user ? "private, no-store" : ANONYMOUS_BOOTSTRAP_CACHE_CONTROL;
      const eventId = currentEventId(db);
      return {
        event: eventRead(db, eventId),
        user: user ? userPayload(user) : null,
        phases: phaseSchedule(db),
        guess_availability: guessAvailability(db),
        backgrounds: listBackgrounds(),
      };
    })
    .get("/api/v1/guess-game/availability", ({ set }) => {
      set.headers["cache-control"] = PUBLIC_API_CACHE_CONTROL;
      return guessAvailability(getDb());
    });
}
