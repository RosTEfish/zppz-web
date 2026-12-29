import type { Database } from "bun:sqlite";
import { getRow } from "../../db/client.ts";
import { utcNowSqlite } from "../../core/time.ts";

export const DEFAULT_EVENT_NAME = "这谱谱这 #5";
export const DEFAULT_EVENT_SLUG = "zppz-current";

export const DEFAULT_EVENT_SETTINGS = {
  participant_song_limit: 5,
  audience_song_limit: 3,
  draw_songs_per_participant: 1,
  true_love_vote_limit_below_14: 3,
  true_love_vote_limit_at_least_14: 3,
  funny_vote_limit: 3,
  announcement_text: "",
  guess_chart_metadata_version: 1,
  phase_mode: "auto",
  manual_phase: null as string | null,
} as const;

export type EventSettingsDefaults = Partial<{
  participant_song_limit: number;
  audience_song_limit: number;
  draw_songs_per_participant: number;
  true_love_vote_limit_below_14: number;
  true_love_vote_limit_at_least_14: number;
  funny_vote_limit: number;
  announcement_text: string;
  guess_chart_metadata_version: number;
  phase_mode: string;
  manual_phase: string | null;
}>;

export function insertEventSettings(db: Database, eventId: number, overrides: EventSettingsDefaults = {}, now = utcNowSqlite()): void {
  const settings = { ...DEFAULT_EVENT_SETTINGS, ...overrides };
  db.query(
    `INSERT INTO event_settings (
      event_id, participant_song_limit, audience_song_limit, draw_songs_per_participant,
      true_love_vote_limit_below_14, true_love_vote_limit_at_least_14, funny_vote_limit,
      announcement_text, guess_chart_metadata_version, phase_mode, manual_phase, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    eventId,
    settings.participant_song_limit,
    settings.audience_song_limit,
    settings.draw_songs_per_participant,
    settings.true_love_vote_limit_below_14,
    settings.true_love_vote_limit_at_least_14,
    settings.funny_vote_limit,
    settings.announcement_text,
    settings.guess_chart_metadata_version,
    settings.phase_mode,
    settings.manual_phase,
    now,
    now,
  );
}

/** Create an event together with its default settings row. */
export function createEventWithDefaults(
  db: Database,
  options: {
    name?: string;
    slug?: string;
    isCurrent?: boolean;
    settings?: EventSettingsDefaults;
    now?: string;
  } = {},
): number {
  const now = options.now ?? utcNowSqlite();
  const row = getRow(
    db,
    "INSERT INTO events (name, slug, is_current, created_at, updated_at) VALUES (?, ?, ?, ?, ?) RETURNING id",
    options.name ?? DEFAULT_EVENT_NAME,
    options.slug ?? DEFAULT_EVENT_SLUG,
    options.isCurrent === false ? 0 : 1,
    now,
    now,
  );
  const eventId = Number(row!.id);
  insertEventSettings(db, eventId, options.settings, now);
  return eventId;
}
