CREATE TABLE IF NOT EXISTS webhook_integrations (
	id VARCHAR(32) NOT NULL,
	name VARCHAR(120) NOT NULL,
	token_hash VARCHAR(64) NOT NULL,
	token_prefix VARCHAR(24) NOT NULL,
	secret_generation INTEGER NOT NULL,
	created_by_id INTEGER,
	is_active BOOLEAN NOT NULL,
	revoked_at DATETIME,
	last_test_at DATETIME,
	created_at DATETIME NOT NULL,
	updated_at DATETIME NOT NULL,
	PRIMARY KEY (id),
	FOREIGN KEY(created_by_id) REFERENCES users (id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ix_webhook_integrations_token_hash ON webhook_integrations (token_hash);
CREATE INDEX IF NOT EXISTS ix_webhook_integrations_is_active ON webhook_integrations (is_active);
CREATE TABLE IF NOT EXISTS webhook_system_states (
	id INTEGER NOT NULL,
	baseline_completed_at DATETIME NOT NULL,
	created_at DATETIME NOT NULL,
	updated_at DATETIME NOT NULL,
	PRIMARY KEY (id)
);
CREATE TABLE IF NOT EXISTS chart_publication_states (
	id INTEGER NOT NULL,
	event_id INTEGER NOT NULL,
	source_type VARCHAR(20) NOT NULL,
	source_id INTEGER NOT NULL,
	revision INTEGER NOT NULL,
	fingerprint VARCHAR(64) NOT NULL,
	source_version VARCHAR(500) NOT NULL,
	snapshot_json TEXT NOT NULL,
	first_published_at DATETIME NOT NULL,
	last_published_at DATETIME NOT NULL,
	created_at DATETIME NOT NULL,
	updated_at DATETIME NOT NULL,
	PRIMARY KEY (id),
	CONSTRAINT uq_chart_publication_source UNIQUE (event_id, source_type, source_id),
	FOREIGN KEY(event_id) REFERENCES events (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_chart_publication_states_event_id ON chart_publication_states (event_id);
CREATE TABLE IF NOT EXISTS webhook_events (
	id VARCHAR(32) NOT NULL,
	event_id INTEGER NOT NULL,
	event_type VARCHAR(40) NOT NULL,
	source_type VARCHAR(20) NOT NULL,
	source_id INTEGER NOT NULL,
	revision INTEGER NOT NULL,
	payload_json TEXT NOT NULL,
	created_at DATETIME NOT NULL,
	updated_at DATETIME NOT NULL,
	PRIMARY KEY (id),
	CONSTRAINT uq_webhook_event_revision UNIQUE (event_id, source_type, source_id, revision),
	FOREIGN KEY(event_id) REFERENCES events (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_webhook_events_event_created ON webhook_events (event_id, created_at);
CREATE TABLE IF NOT EXISTS webhook_endpoints (
	id VARCHAR(32) NOT NULL,
	integration_id VARCHAR(32) NOT NULL,
	callback_url VARCHAR(1000) NOT NULL,
	subscribed_events_json TEXT NOT NULL,
	schema_version INTEGER NOT NULL,
	status VARCHAR(20) NOT NULL,
	activated_at DATETIME,
	verified_at DATETIME,
	consecutive_failures INTEGER NOT NULL,
	last_success_at DATETIME,
	last_failure_at DATETIME,
	last_error VARCHAR(500) NOT NULL,
	created_at DATETIME NOT NULL,
	updated_at DATETIME NOT NULL,
	PRIMARY KEY (id),
	FOREIGN KEY(integration_id) REFERENCES webhook_integrations (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_webhook_endpoints_status ON webhook_endpoints (status);
CREATE UNIQUE INDEX IF NOT EXISTS ix_webhook_endpoints_integration_id ON webhook_endpoints (integration_id);
CREATE TABLE IF NOT EXISTS webhook_event_assets (
	id VARCHAR(32) NOT NULL,
	webhook_event_id VARCHAR(32) NOT NULL,
	object_key VARCHAR(500) NOT NULL,
	content_type VARCHAR(100) NOT NULL,
	width INTEGER NOT NULL,
	height INTEGER NOT NULL,
	size_bytes INTEGER NOT NULL,
	sha256 VARCHAR(64) NOT NULL,
	created_at DATETIME NOT NULL,
	updated_at DATETIME NOT NULL,
	PRIMARY KEY (id),
	FOREIGN KEY(webhook_event_id) REFERENCES webhook_events (id) ON DELETE CASCADE,
	UNIQUE (object_key)
);
CREATE UNIQUE INDEX IF NOT EXISTS ix_webhook_event_assets_webhook_event_id ON webhook_event_assets (webhook_event_id);
CREATE TABLE IF NOT EXISTS webhook_deliveries (
	id INTEGER NOT NULL,
	webhook_event_id VARCHAR(32) NOT NULL,
	endpoint_id VARCHAR(32) NOT NULL,
	status VARCHAR(20) NOT NULL,
	attempts INTEGER NOT NULL,
	next_attempt_at DATETIME,
	lease_until DATETIME,
	response_status INTEGER,
	last_error VARCHAR(500) NOT NULL,
	delivered_at DATETIME,
	created_at DATETIME NOT NULL,
	updated_at DATETIME NOT NULL,
	PRIMARY KEY (id),
	CONSTRAINT uq_webhook_delivery_event_endpoint UNIQUE (webhook_event_id, endpoint_id),
	FOREIGN KEY(webhook_event_id) REFERENCES webhook_events (id) ON DELETE CASCADE,
	FOREIGN KEY(endpoint_id) REFERENCES webhook_endpoints (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_webhook_deliveries_endpoint_created ON webhook_deliveries (endpoint_id, created_at);
CREATE INDEX IF NOT EXISTS ix_webhook_deliveries_status_schedule ON webhook_deliveries (status, next_attempt_at);
CREATE INDEX IF NOT EXISTS ix_webhook_deliveries_status ON webhook_deliveries (status);
