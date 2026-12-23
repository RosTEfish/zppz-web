-- Schema repair is idempotent: missing submission columns and indexes are added if absent.
ALTER TABLE submissions ADD COLUMN source_song_id INTEGER;
ALTER TABLE submissions ADD COLUMN source_kind VARCHAR(20) NOT NULL DEFAULT '';
ALTER TABLE submissions ADD COLUMN track VARCHAR(20) NOT NULL DEFAULT 'normal';
CREATE UNIQUE INDEX IF NOT EXISTS uq_submission_event_user_j_track ON submissions (event_id, user_id) WHERE track = 'j';
CREATE INDEX IF NOT EXISTS ix_submissions_source_song_id ON submissions (source_song_id);
