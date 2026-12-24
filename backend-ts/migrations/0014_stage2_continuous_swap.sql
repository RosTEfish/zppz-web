CREATE TABLE IF NOT EXISTS event_phase_snapshots (
	id INTEGER NOT NULL,
	event_id INTEGER NOT NULL,
	original_phase VARCHAR(30) NOT NULL,
	starts_at DATETIME NOT NULL,
	ends_at DATETIME NOT NULL,
	source_id INTEGER,
	migration_revision VARCHAR(64) NOT NULL,
	created_at DATETIME NOT NULL,
	updated_at DATETIME NOT NULL,
	PRIMARY KEY (id),
	FOREIGN KEY(event_id) REFERENCES events (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_event_phase_snapshots_event_id ON event_phase_snapshots (event_id);
ALTER TABLE swap_rounds ADD COLUMN roll_ends_at DATETIME;
ALTER TABLE swap_rounds ADD COLUMN round_kind VARCHAR(20) NOT NULL DEFAULT 'continuous';
UPDATE swap_rounds SET round_kind = 'legacy', roll_ends_at = ends_at;
CREATE TABLE IF NOT EXISTS swap_excluded_songs (
	id INTEGER NOT NULL,
	event_id INTEGER NOT NULL,
	user_id INTEGER NOT NULL,
	song_id INTEGER NOT NULL,
	created_at DATETIME NOT NULL,
	updated_at DATETIME NOT NULL,
	PRIMARY KEY (id),
	CONSTRAINT uq_swap_excluded_event_user_song UNIQUE (event_id, user_id, song_id),
	FOREIGN KEY(event_id) REFERENCES events (id) ON DELETE CASCADE,
	FOREIGN KEY(user_id) REFERENCES users (id) ON DELETE CASCADE,
	FOREIGN KEY(song_id) REFERENCES songs (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_swap_excluded_songs_event_id ON swap_excluded_songs (event_id);
CREATE INDEX IF NOT EXISTS ix_swap_excluded_songs_user_id ON swap_excluded_songs (user_id);
CREATE INDEX IF NOT EXISTS ix_swap_excluded_songs_song_id ON swap_excluded_songs (song_id);
CREATE INDEX IF NOT EXISTS ix_swap_excluded_event_user ON swap_excluded_songs (event_id, user_id);
INSERT INTO event_phase_snapshots
    (event_id, original_phase, starts_at, ends_at, source_id, migration_revision, created_at, updated_at)
SELECT event_id, phase, starts_at, ends_at, id, '0014_stage2_continuous_swap', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM event_phases
WHERE phase IN ('draw', 'swap', 'submission_2')
  AND NOT EXISTS (
    SELECT 1 FROM event_phase_snapshots s
    WHERE s.migration_revision = '0014_stage2_continuous_swap' AND s.source_id = event_phases.id
  );
UPDATE event_phases
SET starts_at = (SELECT starts_at FROM event_phases AS swap WHERE swap.event_id = event_phases.event_id AND swap.phase = 'swap'),
    ends_at = event_phases.ends_at
WHERE phase = 'submission_2'
  AND EXISTS (SELECT 1 FROM event_phases AS swap WHERE swap.event_id = event_phases.event_id AND swap.phase = 'swap');
DELETE FROM event_phases
WHERE phase = 'swap'
  AND EXISTS (SELECT 1 FROM event_phases AS stage2 WHERE stage2.event_id = event_phases.event_id AND stage2.phase = 'submission_2');
UPDATE event_phases SET phase = 'submission_2' WHERE phase = 'swap';
DELETE FROM event_phases WHERE phase = 'draw';
UPDATE event_settings SET phase_mode = 'auto', manual_phase = NULL WHERE manual_phase = 'draw';
UPDATE event_settings SET manual_phase = 'submission_2' WHERE manual_phase = 'swap';
INSERT INTO swap_excluded_songs (event_id, user_id, song_id, created_at, updated_at)
SELECT DISTINCT rounds.event_id, requests.user_id, assignments.song_id, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM swap_request_items AS items
JOIN swap_requests AS requests ON requests.id = items.request_id
JOIN swap_rounds AS rounds ON rounds.id = requests.round_id
JOIN draw_assignments AS assignments ON assignments.id = items.original_assignment_id
WHERE requests.status = 'completed'
  AND NOT EXISTS (
      SELECT 1 FROM swap_excluded_songs AS existing
      WHERE existing.event_id = rounds.event_id
        AND existing.user_id = requests.user_id
        AND existing.song_id = assignments.song_id
  );
