import type { Database } from "bun:sqlite";
import { ApiError } from "../../core/errors.ts";
import { sqliteFromInput, utcNowSqlite } from "../../core/time.ts";
import { transaction } from "../../db/client.ts";
import { recordSources } from "../realtime/outbox.ts";
import { moveOpenSwapWindow } from "../swap/service.ts";
import type { PhaseName } from "./phasePolicy.ts";

export type PhaseScheduleInput = {
  phase_mode?: "auto" | "manual";
  manual_phase?: PhaseName | null;
  phases: Array<{ phase: PhaseName; starts_at: string; ends_at: string }>;
};

type PhaseWindow = { phase: PhaseName; starts: string; ends: string };

/** Stored timestamps sort in time order as text. */
function validatedWindows(phases: PhaseScheduleInput["phases"]): PhaseWindow[] {
  const seen = new Set<string>();
  const windows = phases.map(({ phase, starts_at, ends_at }) => {
    if (seen.has(phase)) throw new ApiError(422, `Duplicate phase window: ${phase}`);
    seen.add(phase);
    const starts = sqliteFromInput(starts_at);
    const ends = sqliteFromInput(ends_at);
    if (!starts || !ends || starts >= ends) throw new ApiError(422, `Invalid time window for phase: ${phase}`);
    return { phase, starts, ends };
  });
  windows.sort((left, right) => (left.starts < right.starts ? -1 : left.starts > right.starts ? 1 : 0));
  windows.forEach((current, index) => {
    const previous = windows[index - 1];
    if (previous && current.starts < previous.ends) throw new ApiError(422, `Phase windows overlap: ${previous.phase} and ${current.phase}`);
  });
  return windows;
}

export function updatePhaseSchedule(db: Database, eventId: number, input: PhaseScheduleInput): void {
  const mode = input.phase_mode ?? "auto";
  const manualPhase = input.manual_phase ?? null;
  if (mode === "manual" && !manualPhase) throw new ApiError(422, "manual_phase is required in manual mode");
  if (mode === "auto" && manualPhase) throw new ApiError(422, "manual_phase must be null in auto mode");
  const windows = validatedWindows(input.phases);
  transaction(db, () => {
    const now = utcNowSqlite();
    let changes = db
      .query("DELETE FROM event_phases WHERE event_id = ? AND phase NOT IN (SELECT value FROM json_each(?))")
      .run(eventId, JSON.stringify(windows.map((window) => window.phase))).changes;
    const save = db.query(
      `INSERT INTO event_phases (event_id, phase, starts_at, ends_at, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5)
       ON CONFLICT (event_id, phase) DO UPDATE SET starts_at = ?3, ends_at = ?4, updated_at = ?5`,
    );
    for (const { phase, starts, ends } of windows) changes += save.run(eventId, phase, starts, ends, now).changes;
    db.query("UPDATE event_settings SET phase_mode = ?, manual_phase = ?, updated_at = ? WHERE event_id = ?").run(mode, manualPhase, now, eventId);
    recordSources(db, "contest.updated", changes ? ["EventPhase", "EventSetting"] : ["EventSetting"]);
    if (moveOpenSwapWindow(db, eventId)) recordSources(db, "swap.updated", ["SwapRound"]);
  });
}
