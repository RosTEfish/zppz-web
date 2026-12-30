CREATE TABLE IF NOT EXISTS preview_bundles (
	id INTEGER NOT NULL,
	event_id INTEGER NOT NULL,
	source_type VARCHAR(24) NOT NULL,
	source_id INTEGER NOT NULL,
	source_storage_path VARCHAR(500) NOT NULL,
	status VARCHAR(20) NOT NULL,
	maidata_key VARCHAR(500),
	track_key VARCHAR(500),
	background_key VARCHAR(500),
	video_key VARCHAR(500),
	maidata_mime VARCHAR(100),
	track_mime VARCHAR(100),
	background_mime VARCHAR(100),
	video_mime VARCHAR(100),
	error_code VARCHAR(64) NOT NULL,
	error_message VARCHAR(500) NOT NULL,
	created_at DATETIME NOT NULL,
	updated_at DATETIME NOT NULL,
	PRIMARY KEY (id),
	CONSTRAINT uq_preview_bundle_source UNIQUE (event_id, source_type, source_id),
	CONSTRAINT ck_preview_bundle_source_type CHECK (source_type IN ('submission', 'admin_archive')),
	CONSTRAINT ck_preview_bundle_status CHECK (status IN ('processing', 'ready', 'unsupported', 'failed')),
	FOREIGN KEY(event_id) REFERENCES events (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_preview_bundles_event_status ON preview_bundles (event_id, status);
CREATE INDEX IF NOT EXISTS ix_preview_bundles_event_id ON preview_bundles (event_id);
