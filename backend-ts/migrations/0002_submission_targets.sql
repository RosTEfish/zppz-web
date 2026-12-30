-- Data purge of legacy current-event submissions is applied by migrate.ts
-- because it also unlinks files under DATA_DIR, matching Alembic 0002.
ALTER TABLE event_settings ADD COLUMN submissions_open BOOLEAN NOT NULL DEFAULT 0;
ALTER TABLE submissions ADD COLUMN source_song_id INTEGER;
ALTER TABLE submissions ADD COLUMN source_kind VARCHAR(20) NOT NULL DEFAULT '';
ALTER TABLE submissions ADD COLUMN track VARCHAR(20) NOT NULL DEFAULT 'normal';
CREATE UNIQUE INDEX IF NOT EXISTS uq_submission_event_user_j_track ON submissions (event_id, user_id) WHERE track = 'j';
CREATE INDEX IF NOT EXISTS ix_submissions_source_song_id ON submissions (source_song_id);
CREATE TABLE IF NOT EXISTS admin_guess_archives (
	id INTEGER NOT NULL,
	event_id INTEGER NOT NULL,
	uploaded_by_id INTEGER,
	file_name VARCHAR(255) NOT NULL,
	storage_path VARCHAR(500) NOT NULL,
	file_size INTEGER NOT NULL,
	created_at DATETIME NOT NULL,
	updated_at DATETIME NOT NULL,
	PRIMARY KEY (id),
	FOREIGN KEY(event_id) REFERENCES events (id) ON DELETE CASCADE,
	FOREIGN KEY(uploaded_by_id) REFERENCES users (id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS ix_admin_guess_archives_event_id ON admin_guess_archives (event_id);
