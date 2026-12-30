import type { Database } from "bun:sqlite";
import { parseSqliteUtc } from "../../core/time.ts";

export const PHASES = ["registration", "submission_1", "submission_2", "submission_buffer", "guess"] as const;
export type PhaseName = (typeof PHASES)[number];

export type PhaseCapabilities = {
  song_pool_edit: boolean;
  submission: boolean;
  swap: boolean;
  normal_submission_public: boolean;
  author_guess: boolean;
  quality_vote: boolean;
};

const CAPABILITIES: Record<PhaseName, PhaseCapabilities> = {
  registration: caps({ song_pool_edit: true }),
  submission_1: caps({ submission: true }),
  submission_2: caps({ submission: true, swap: true }),
  submission_buffer: caps({
    submission: true,
    swap: true,
    normal_submission_public: true,
    author_guess: true,
    quality_vote: true,
  }),
  guess: caps({ normal_submission_public: true, author_guess: true, quality_vote: true }),
};

const INACTIVE = caps({});
const POST_GUESS = caps({ normal_submission_public: true });
export const ALWAYS_PUBLIC_CHART_SOURCE_TYPES = new Set(["admin", "j", "exhibition"]);

function caps(partial: Partial<PhaseCapabilities>): PhaseCapabilities {
  return {
    song_pool_edit: false,
    submission: false,
    swap: false,
    normal_submission_public: false,
    author_guess: false,
    quality_vote: false,
    ...partial,
  };
}

export type PhaseStatus = {
  active_phase: string | null;
  capabilities: PhaseCapabilities;
  next_transition_at: Date | null;
};

type EventRow = { id: number };
type SettingsRow = { phase_mode: string; manual_phase: string | null };
type PhaseRow = { id: number; phase: string; starts_at: string; ends_at: string };

export function loadCurrentEvent(db: Database): (EventRow & { settings: SettingsRow | null; phases: PhaseRow[] }) | null {
  const event = db.query("SELECT * FROM events WHERE is_current = 1").get() as EventRow | null;
  if (!event) return null;
  const settings = db.query("SELECT * FROM event_settings WHERE event_id = ?").get(event.id) as SettingsRow | null;
  const phases = db.query("SELECT * FROM event_phases WHERE event_id = ?").all(event.id) as PhaseRow[];
  return { ...event, settings, phases };
}

export function registrationWindowClosed(db: Database, now = new Date()): boolean {
  const event = loadCurrentEvent(db);
  if (!event?.settings) return false;
  if (event.settings.phase_mode === "manual" && event.settings.manual_phase === "registration") return false;
  const registration = event.phases.find((row) => row.phase === "registration");
  if (!registration) return false;
  const ends = parseSqliteUtc(registration.ends_at);
  return Boolean(ends && ends.getTime() <= now.getTime());
}

export function getPhaseStatus(db: Database, now = new Date()): PhaseStatus {
  const event = loadCurrentEvent(db);
  if (!event?.settings) return { active_phase: "registration", capabilities: CAPABILITIES.registration, next_transition_at: null };
  if (event.settings.phase_mode === "manual" && PHASES.includes(event.settings.manual_phase as PhaseName)) {
    const active = event.settings.manual_phase as PhaseName;
    return { active_phase: active, capabilities: CAPABILITIES[active], next_transition_at: null };
  }
  const rows = event.phases
    .filter((row) => PHASES.includes(row.phase as PhaseName))
    .map((row) => ({
      row,
      starts: parseSqliteUtc(row.starts_at)!,
      ends: parseSqliteUtc(row.ends_at)!,
    }))
    .sort((a, b) => a.starts.getTime() - b.starts.getTime() || a.ends.getTime() - b.ends.getTime() || a.row.id - b.row.id);
  if (!rows.length) return { active_phase: "registration", capabilities: CAPABILITIES.registration, next_transition_at: null };
  let active: PhaseName | null = null;
  if (now.getTime() < rows[0]!.starts.getTime()) active = "registration";
  else {
    for (const item of rows) {
      if (item.starts.getTime() <= now.getTime() && now.getTime() < item.ends.getTime()) {
        active = item.row.phase as PhaseName;
        break;
      }
    }
  }
  const future = rows.flatMap((item) => [item.starts, item.ends]).filter((value) => value.getTime() > now.getTime());
  const next = future.length ? new Date(Math.min(...future.map((value) => value.getTime()))) : null;
  let capabilities = INACTIVE;
  if (active) capabilities = CAPABILITIES[active];
  else if (rows.some((item) => item.row.phase === "guess" && item.ends.getTime() <= now.getTime())) capabilities = POST_GUESS;
  return { active_phase: active, capabilities, next_transition_at: next };
}

export function can(status: PhaseStatus, capability: keyof PhaseCapabilities): boolean {
  return Boolean(status.capabilities[capability]);
}
