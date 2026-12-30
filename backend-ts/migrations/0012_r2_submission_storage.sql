CREATE TABLE IF NOT EXISTS submission_upload_intents (
	id VARCHAR(32) NOT NULL,
	event_id INTEGER NOT NULL,
	user_id INTEGER NOT NULL,
	source_song_id INTEGER,
	replace_submission_id INTEGER,
	result_submission_id INTEGER,
	track VARCHAR(20) NOT NULL,
	file_name VARCHAR(255) NOT NULL,
	file_size INTEGER NOT NULL,
	content_type VARCHAR(100) NOT NULL,
	object_key VARCHAR(500) NOT NULL,
	acknowledge_ban_warning BOOLEAN NOT NULL,
	is_admin BOOLEAN NOT NULL,
	status VARCHAR(20) NOT NULL,
	error_message VARCHAR(500) NOT NULL,
	expires_at DATETIME NOT NULL,
	created_at DATETIME NOT NULL,
	updated_at DATETIME NOT NULL,
	PRIMARY KEY (id),
	FOREIGN KEY(event_id) REFERENCES events (id) ON DELETE CASCADE,
	FOREIGN KEY(user_id) REFERENCES users (id) ON DELETE CASCADE,
	FOREIGN KEY(source_song_id) REFERENCES songs (id) ON DELETE CASCADE,
	FOREIGN KEY(replace_submission_id) REFERENCES submissions (id) ON DELETE CASCADE,
	FOREIGN KEY(result_submission_id) REFERENCES submissions (id) ON DELETE SET NULL,
	UNIQUE (object_key)
);
CREATE INDEX IF NOT EXISTS ix_submission_upload_intents_status ON submission_upload_intents (status);
CREATE INDEX IF NOT EXISTS ix_submission_upload_intents_event_id ON submission_upload_intents (event_id);
CREATE INDEX IF NOT EXISTS ix_submission_upload_intents_expires_at ON submission_upload_intents (expires_at);
CREATE INDEX IF NOT EXISTS ix_submission_upload_intents_user_id ON submission_upload_intents (user_id);
CREATE TABLE IF NOT EXISTS storage_deletions (
	id INTEGER NOT NULL,
	object_key VARCHAR(500) NOT NULL,
	attempts INTEGER NOT NULL,
	last_error VARCHAR(500) NOT NULL,
	created_at DATETIME NOT NULL,
	updated_at DATETIME NOT NULL,
	PRIMARY KEY (id),
	UNIQUE (object_key)
);
