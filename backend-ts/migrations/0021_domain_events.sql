CREATE TABLE IF NOT EXISTS domain_events (
	id INTEGER NOT NULL,
	topic VARCHAR(64) NOT NULL,
	scope VARCHAR(20) NOT NULL,
	subject_user_id INTEGER,
	payload_json TEXT NOT NULL,
	created_at DATETIME NOT NULL,
	PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS ix_domain_events_created_at ON domain_events (created_at);
