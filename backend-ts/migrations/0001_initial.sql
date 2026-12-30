-- Empty databases receive the current schema, matching Alembic 0001 create_all on today's models.
CREATE TABLE IF NOT EXISTS roles (
	id INTEGER NOT NULL, 
	name VARCHAR(64) NOT NULL, 
	label VARCHAR(100) NOT NULL, 
	created_at DATETIME NOT NULL, 
	updated_at DATETIME NOT NULL, 
	PRIMARY KEY (id), 
	UNIQUE (name)
);
CREATE TABLE IF NOT EXISTS users (
	id INTEGER NOT NULL, 
	user_code VARCHAR(64) NOT NULL, 
	qq_id VARCHAR(32) NOT NULL, 
	password_hash VARCHAR(255) NOT NULL, 
	identity VARCHAR(20) NOT NULL, 
	display_name VARCHAR(100) NOT NULL, 
	is_active BOOLEAN NOT NULL, 
	created_at DATETIME NOT NULL, 
	updated_at DATETIME NOT NULL, 
	PRIMARY KEY (id)
);
CREATE UNIQUE INDEX IF NOT EXISTS ix_users_user_code ON users (user_code);
CREATE TABLE IF NOT EXISTS events (
	id INTEGER NOT NULL, 
	name VARCHAR(200) NOT NULL, 
	slug VARCHAR(120) NOT NULL, 
	is_current BOOLEAN NOT NULL, 
	created_at DATETIME NOT NULL, 
	updated_at DATETIME NOT NULL, 
	PRIMARY KEY (id), 
	UNIQUE (slug)
);
CREATE INDEX IF NOT EXISTS ix_events_is_current ON events (is_current);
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
CREATE TABLE IF NOT EXISTS webhook_system_states (
	id INTEGER NOT NULL, 
	baseline_completed_at DATETIME NOT NULL, 
	last_publication_scan_at DATETIME, 
	last_visibility_key VARCHAR(64), 
	created_at DATETIME NOT NULL, 
	updated_at DATETIME NOT NULL, 
	PRIMARY KEY (id)
);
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
CREATE TABLE IF NOT EXISTS user_roles (
	user_id INTEGER NOT NULL, 
	role_id INTEGER NOT NULL, 
	PRIMARY KEY (user_id, role_id), 
	FOREIGN KEY(user_id) REFERENCES users (id) ON DELETE CASCADE, 
	FOREIGN KEY(role_id) REFERENCES roles (id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS user_sessions (
	id INTEGER NOT NULL, 
	user_id INTEGER NOT NULL, 
	token_hash VARCHAR(128) NOT NULL, 
	expires_at DATETIME NOT NULL, 
	created_at DATETIME NOT NULL, 
	updated_at DATETIME NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(user_id) REFERENCES users (id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS ix_user_sessions_token_hash ON user_sessions (token_hash);
CREATE INDEX IF NOT EXISTS ix_user_sessions_expires_at ON user_sessions (expires_at);
CREATE INDEX IF NOT EXISTS ix_user_sessions_user_id ON user_sessions (user_id);
CREATE TABLE IF NOT EXISTS event_phases (
	id INTEGER NOT NULL, 
	event_id INTEGER NOT NULL, 
	phase VARCHAR(30) NOT NULL, 
	starts_at DATETIME NOT NULL, 
	ends_at DATETIME NOT NULL, 
	created_at DATETIME NOT NULL, 
	updated_at DATETIME NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_event_phase_name UNIQUE (event_id, phase), 
	FOREIGN KEY(event_id) REFERENCES events (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_event_phases_event_id ON event_phases (event_id);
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
CREATE TABLE IF NOT EXISTS songs (
	id INTEGER NOT NULL, 
	event_id INTEGER NOT NULL, 
	submitted_by_id INTEGER NOT NULL, 
	song_name VARCHAR(200) NOT NULL, 
	artist VARCHAR(100) NOT NULL, 
	song_type VARCHAR(1) NOT NULL, 
	remark VARCHAR(500) NOT NULL, 
	created_at DATETIME NOT NULL, 
	updated_at DATETIME NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(event_id) REFERENCES events (id) ON DELETE CASCADE, 
	FOREIGN KEY(submitted_by_id) REFERENCES users (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_songs_event_submitter ON songs (event_id, submitted_by_id);
CREATE INDEX IF NOT EXISTS ix_songs_event_id ON songs (event_id);
CREATE INDEX IF NOT EXISTS ix_songs_submitted_by_id ON songs (submitted_by_id);
CREATE TABLE IF NOT EXISTS ban_imports (
	id INTEGER NOT NULL, 
	file_name VARCHAR(255) NOT NULL, 
	file_sha256 VARCHAR(64) NOT NULL, 
	parser_version INTEGER DEFAULT '2' NOT NULL, 
	status VARCHAR(20) NOT NULL, 
	entry_count INTEGER NOT NULL, 
	issue_count INTEGER NOT NULL, 
	preview_json TEXT NOT NULL, 
	uploaded_by_id INTEGER, 
	published_at DATETIME, 
	created_at DATETIME NOT NULL, 
	updated_at DATETIME NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(uploaded_by_id) REFERENCES users (id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS ix_ban_imports_status_published_at ON ban_imports (status, published_at);
CREATE INDEX IF NOT EXISTS ix_ban_imports_file_sha256 ON ban_imports (file_sha256);
CREATE TABLE IF NOT EXISTS swap_rounds (
	id INTEGER NOT NULL, 
	event_id INTEGER NOT NULL, 
	round_number INTEGER NOT NULL, 
	starts_at DATETIME NOT NULL, 
	ends_at DATETIME NOT NULL, 
	roll_ends_at DATETIME, 
	round_kind VARCHAR(20) NOT NULL, 
	status VARCHAR(20) NOT NULL, 
	random_seed VARCHAR(128) NOT NULL, 
	finalized_at DATETIME, 
	created_at DATETIME NOT NULL, 
	updated_at DATETIME NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_swap_round_event_number UNIQUE (event_id, round_number), 
	FOREIGN KEY(event_id) REFERENCES events (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_swap_rounds_event_id ON swap_rounds (event_id);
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
	video_status VARCHAR(20) NOT NULL, 
	video_error_message VARCHAR(500) NOT NULL, 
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
CREATE TABLE IF NOT EXISTS j_track_submissions (
	id INTEGER NOT NULL, 
	event_id INTEGER NOT NULL, 
	user_id INTEGER NOT NULL, 
	file_name VARCHAR(255) NOT NULL, 
	storage_path VARCHAR(500) NOT NULL, 
	file_size INTEGER NOT NULL, 
	created_at DATETIME NOT NULL, 
	updated_at DATETIME NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_j_track_event_user UNIQUE (event_id, user_id), 
	FOREIGN KEY(event_id) REFERENCES events (id) ON DELETE CASCADE, 
	FOREIGN KEY(user_id) REFERENCES users (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_j_track_submissions_event_id ON j_track_submissions (event_id);
CREATE INDEX IF NOT EXISTS ix_j_track_submissions_user_id ON j_track_submissions (user_id);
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
CREATE TABLE IF NOT EXISTS guess_charts (
	id INTEGER NOT NULL, 
	event_id INTEGER NOT NULL, 
	title VARCHAR(200) NOT NULL, 
	author VARCHAR(100) NOT NULL, 
	designer VARCHAR(200) NOT NULL, 
	level VARCHAR(20) NOT NULL, 
	lane VARCHAR(20) NOT NULL, 
	guess_group_key VARCHAR(300) NOT NULL, 
	source_submission_type VARCHAR(20) NOT NULL, 
	source_submission_id INTEGER, 
	source_level_slot VARCHAR(10) NOT NULL, 
	cover_path VARCHAR(500) NOT NULL, 
	storage_path VARCHAR(500) NOT NULL, 
	is_self_selected BOOLEAN NOT NULL, 
	plays INTEGER NOT NULL, 
	love_vote_bucket_override VARCHAR(20), 
	created_at DATETIME NOT NULL, 
	updated_at DATETIME NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(event_id) REFERENCES events (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_guess_charts_event_id ON guess_charts (event_id);
CREATE INDEX IF NOT EXISTS ix_guess_charts_guess_group_key ON guess_charts (guess_group_key);
CREATE INDEX IF NOT EXISTS ix_guess_charts_event_source ON guess_charts (event_id, source_submission_type, source_submission_id);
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
CREATE TABLE IF NOT EXISTS guess_author_candidates (
	id INTEGER NOT NULL, 
	event_id INTEGER NOT NULL, 
	user_id INTEGER NOT NULL, 
	display_id VARCHAR(64) NOT NULL, 
	created_at DATETIME NOT NULL, 
	updated_at DATETIME NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_author_candidate_event_user UNIQUE (event_id, user_id), 
	FOREIGN KEY(event_id) REFERENCES events (id) ON DELETE CASCADE, 
	FOREIGN KEY(user_id) REFERENCES users (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_guess_author_candidates_user_id ON guess_author_candidates (user_id);
CREATE INDEX IF NOT EXISTS ix_guess_author_candidates_event_id ON guess_author_candidates (event_id);
CREATE TABLE IF NOT EXISTS import_issues (
	id INTEGER NOT NULL, 
	event_id INTEGER NOT NULL, 
	source_type VARCHAR(50) NOT NULL, 
	source_id INTEGER, 
	file_name VARCHAR(255) NOT NULL, 
	issue_type VARCHAR(50) NOT NULL, 
	message VARCHAR(500) NOT NULL, 
	created_at DATETIME NOT NULL, 
	updated_at DATETIME NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(event_id) REFERENCES events (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_import_issues_event_id ON import_issues (event_id);
CREATE TABLE IF NOT EXISTS ban_entries (
	id INTEGER NOT NULL, 
	import_id INTEGER NOT NULL, 
	round_label VARCHAR(120) NOT NULL, 
	song_name VARCHAR(200) NOT NULL, 
	artist VARCHAR(200) NOT NULL, 
	remark VARCHAR(500) NOT NULL, 
	normalized_song_name VARCHAR(200) NOT NULL, 
	normalized_artist VARCHAR(200) NOT NULL, 
	created_at DATETIME NOT NULL, 
	updated_at DATETIME NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(import_id) REFERENCES ban_imports (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_ban_entries_import_normalized ON ban_entries (import_id, normalized_song_name, normalized_artist);
CREATE INDEX IF NOT EXISTS ix_ban_entries_import_round ON ban_entries (import_id, round_label);
CREATE INDEX IF NOT EXISTS ix_ban_entries_import_id ON ban_entries (import_id);
CREATE TABLE IF NOT EXISTS draw_assignments (
	id INTEGER NOT NULL, 
	event_id INTEGER NOT NULL, 
	assigned_to_id INTEGER NOT NULL, 
	song_id INTEGER NOT NULL, 
	status VARCHAR(20) NOT NULL, 
	draw_kind VARCHAR(20) NOT NULL, 
	replaces_assignment_id INTEGER, 
	created_at DATETIME NOT NULL, 
	updated_at DATETIME NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(event_id) REFERENCES events (id) ON DELETE CASCADE, 
	FOREIGN KEY(assigned_to_id) REFERENCES users (id) ON DELETE CASCADE, 
	FOREIGN KEY(song_id) REFERENCES songs (id) ON DELETE CASCADE, 
	FOREIGN KEY(replaces_assignment_id) REFERENCES draw_assignments (id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS ix_draw_assignments_event_assignee_status ON draw_assignments (event_id, assigned_to_id, status);
CREATE INDEX IF NOT EXISTS ix_draw_assignments_event_id ON draw_assignments (event_id);
CREATE INDEX IF NOT EXISTS ix_draw_assignments_song_id ON draw_assignments (song_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_draw_event_active_song ON draw_assignments (event_id, song_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS ix_draw_assignments_assigned_to_id ON draw_assignments (assigned_to_id);
CREATE INDEX IF NOT EXISTS ix_draw_assignments_replaces_assignment_id ON draw_assignments (replaces_assignment_id);
CREATE TABLE IF NOT EXISTS swap_requests (
	id INTEGER NOT NULL, 
	round_id INTEGER NOT NULL, 
	user_id INTEGER NOT NULL, 
	status VARCHAR(20) NOT NULL, 
	error_message VARCHAR(500) NOT NULL, 
	created_at DATETIME NOT NULL, 
	updated_at DATETIME NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(round_id) REFERENCES swap_rounds (id) ON DELETE CASCADE, 
	FOREIGN KEY(user_id) REFERENCES users (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_swap_requests_user_id ON swap_requests (user_id);
CREATE INDEX IF NOT EXISTS ix_swap_requests_round_id ON swap_requests (round_id);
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
CREATE INDEX IF NOT EXISTS ix_swap_excluded_songs_user_id ON swap_excluded_songs (user_id);
CREATE INDEX IF NOT EXISTS ix_swap_excluded_songs_song_id ON swap_excluded_songs (song_id);
CREATE INDEX IF NOT EXISTS ix_swap_excluded_event_user ON swap_excluded_songs (event_id, user_id);
CREATE INDEX IF NOT EXISTS ix_swap_excluded_songs_event_id ON swap_excluded_songs (event_id);
CREATE TABLE IF NOT EXISTS submissions (
	id INTEGER NOT NULL, 
	event_id INTEGER NOT NULL, 
	user_id INTEGER NOT NULL, 
	source_song_id INTEGER, 
	source_kind VARCHAR(20) NOT NULL, 
	track VARCHAR(20) NOT NULL, 
	file_name VARCHAR(255) NOT NULL, 
	storage_path VARCHAR(500) NOT NULL, 
	public_storage_path VARCHAR(500), 
	public_file_size INTEGER, 
	public_package_status VARCHAR(20) NOT NULL, 
	public_package_message VARCHAR(500) NOT NULL, 
	track_duration_seconds FLOAT, 
	has_readme BOOLEAN, 
	file_size INTEGER NOT NULL, 
	review_status VARCHAR(20) NOT NULL, 
	review_note VARCHAR(500) NOT NULL, 
	created_at DATETIME NOT NULL, 
	updated_at DATETIME NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_submission_event_user_song UNIQUE (event_id, user_id, source_song_id), 
	CONSTRAINT ck_submission_track_type CHECK (track IN ('normal', 'j', 'exhibition')), 
	CONSTRAINT ck_submission_source_song_required CHECK (track = 'exhibition' OR source_song_id IS NOT NULL), 
	FOREIGN KEY(event_id) REFERENCES events (id) ON DELETE CASCADE, 
	FOREIGN KEY(user_id) REFERENCES users (id) ON DELETE CASCADE, 
	CONSTRAINT fk_submissions_source_song_id FOREIGN KEY(source_song_id) REFERENCES songs (id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS ix_submissions_user_id ON submissions (user_id);
CREATE INDEX IF NOT EXISTS ix_submissions_event_user_track ON submissions (event_id, user_id, track);
CREATE INDEX IF NOT EXISTS ix_submissions_event_id ON submissions (event_id);
CREATE INDEX IF NOT EXISTS ix_submissions_source_song_id ON submissions (source_song_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_submission_event_user_j_track ON submissions (event_id, user_id) WHERE track = 'j';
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
CREATE TABLE IF NOT EXISTS guess_votes (
	id INTEGER NOT NULL, 
	chart_id INTEGER NOT NULL, 
	user_id INTEGER NOT NULL, 
	vote_type VARCHAR(20) NOT NULL, 
	created_at DATETIME NOT NULL, 
	updated_at DATETIME NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_guess_vote_chart_user_type UNIQUE (chart_id, user_id, vote_type), 
	FOREIGN KEY(chart_id) REFERENCES guess_charts (id) ON DELETE CASCADE, 
	FOREIGN KEY(user_id) REFERENCES users (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_guess_votes_chart_id ON guess_votes (chart_id);
CREATE INDEX IF NOT EXISTS ix_guess_votes_user_id ON guess_votes (user_id);
CREATE INDEX IF NOT EXISTS ix_guess_votes_user_type ON guess_votes (user_id, vote_type);
CREATE TABLE IF NOT EXISTS guess_comments (
	id INTEGER NOT NULL, 
	chart_id INTEGER NOT NULL, 
	user_id INTEGER NOT NULL, 
	content VARCHAR(500) NOT NULL, 
	created_at DATETIME NOT NULL, 
	updated_at DATETIME NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(chart_id) REFERENCES guess_charts (id) ON DELETE CASCADE, 
	FOREIGN KEY(user_id) REFERENCES users (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_guess_comments_chart_created ON guess_comments (chart_id, created_at);
CREATE INDEX IF NOT EXISTS ix_guess_comments_chart_id ON guess_comments (chart_id);
CREATE INDEX IF NOT EXISTS ix_guess_comments_user_id ON guess_comments (user_id);
CREATE TABLE IF NOT EXISTS guess_author_guesses (
	id INTEGER NOT NULL, 
	chart_id INTEGER NOT NULL, 
	user_id INTEGER NOT NULL, 
	guessed_user_id INTEGER NOT NULL, 
	created_at DATETIME NOT NULL, 
	updated_at DATETIME NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_author_guess_chart_user UNIQUE (chart_id, user_id), 
	FOREIGN KEY(chart_id) REFERENCES guess_charts (id) ON DELETE CASCADE, 
	FOREIGN KEY(user_id) REFERENCES users (id) ON DELETE CASCADE, 
	FOREIGN KEY(guessed_user_id) REFERENCES users (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_guess_author_guesses_guessed_user_id ON guess_author_guesses (guessed_user_id);
CREATE INDEX IF NOT EXISTS ix_guess_author_guesses_chart_id ON guess_author_guesses (chart_id);
CREATE INDEX IF NOT EXISTS ix_guess_author_guesses_user_id ON guess_author_guesses (user_id);
CREATE TABLE IF NOT EXISTS ban_aliases (
	id INTEGER NOT NULL, 
	entry_id INTEGER NOT NULL, 
	song_name VARCHAR(200) NOT NULL, 
	artist VARCHAR(200) NOT NULL, 
	normalized_song_name VARCHAR(200) NOT NULL, 
	normalized_artist VARCHAR(200) NOT NULL, 
	source VARCHAR(20) NOT NULL, 
	confirmed_by_id INTEGER, 
	confirmed_at DATETIME, 
	created_at DATETIME NOT NULL, 
	updated_at DATETIME NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_ban_alias_entry_keys UNIQUE (entry_id, normalized_song_name, normalized_artist), 
	FOREIGN KEY(entry_id) REFERENCES ban_entries (id) ON DELETE CASCADE, 
	FOREIGN KEY(confirmed_by_id) REFERENCES users (id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS ix_ban_aliases_entry_id ON ban_aliases (entry_id);
CREATE INDEX IF NOT EXISTS ix_ban_aliases_normalized ON ban_aliases (normalized_song_name, normalized_artist);
CREATE TABLE IF NOT EXISTS ban_external_evidence (
	id INTEGER NOT NULL, 
	import_id INTEGER NOT NULL, 
	entry_id INTEGER, 
	provider VARCHAR(80) NOT NULL, 
	query_text VARCHAR(500) NOT NULL, 
	source_url VARCHAR(1000) NOT NULL, 
	summary VARCHAR(1000) NOT NULL, 
	status VARCHAR(20) NOT NULL, 
	created_at DATETIME NOT NULL, 
	updated_at DATETIME NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(import_id) REFERENCES ban_imports (id) ON DELETE CASCADE, 
	FOREIGN KEY(entry_id) REFERENCES ban_entries (id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS ix_ban_external_evidence_entry_id ON ban_external_evidence (entry_id);
CREATE INDEX IF NOT EXISTS ix_ban_external_evidence_import_id ON ban_external_evidence (import_id);
CREATE TABLE IF NOT EXISTS swap_request_items (
	id INTEGER NOT NULL, 
	request_id INTEGER NOT NULL, 
	original_assignment_id INTEGER NOT NULL, 
	replacement_assignment_id INTEGER, 
	position INTEGER NOT NULL, 
	created_at DATETIME NOT NULL, 
	updated_at DATETIME NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_swap_item_request_assignment UNIQUE (request_id, original_assignment_id), 
	CONSTRAINT uq_swap_item_request_position UNIQUE (request_id, position), 
	FOREIGN KEY(request_id) REFERENCES swap_requests (id) ON DELETE CASCADE, 
	FOREIGN KEY(original_assignment_id) REFERENCES draw_assignments (id) ON DELETE RESTRICT, 
	FOREIGN KEY(replacement_assignment_id) REFERENCES draw_assignments (id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS ix_swap_request_items_original_assignment_id ON swap_request_items (original_assignment_id);
CREATE INDEX IF NOT EXISTS ix_swap_request_items_replacement_assignment_id ON swap_request_items (replacement_assignment_id);
CREATE INDEX IF NOT EXISTS ix_swap_request_items_request_id ON swap_request_items (request_id);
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
CREATE TABLE IF NOT EXISTS submission_processing_jobs (
	id VARCHAR(32) NOT NULL, 
	upload_intent_id VARCHAR(32), 
	event_id INTEGER NOT NULL, 
	user_id INTEGER NOT NULL, 
	job_type VARCHAR(24) NOT NULL, 
	source_song_id INTEGER, 
	replace_submission_id INTEGER, 
	result_submission_id INTEGER, 
	source_storage_path VARCHAR(500) NOT NULL, 
	source_version VARCHAR(64) NOT NULL, 
	status VARCHAR(20) NOT NULL, 
	stage VARCHAR(24) NOT NULL, 
	attempts INTEGER NOT NULL, 
	next_attempt_at DATETIME, 
	lease_until DATETIME, 
	accepted_at DATETIME, 
	finished_at DATETIME, 
	superseded_at DATETIME, 
	error_code VARCHAR(64) NOT NULL, 
	error_message VARCHAR(500) NOT NULL, 
	stage_timings_json TEXT NOT NULL, 
	created_at DATETIME NOT NULL, 
	updated_at DATETIME NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT ck_submission_job_type CHECK (job_type IN ('upload', 'resources_rebuild')), 
	CONSTRAINT ck_submission_job_status CHECK (status IN ('queued', 'processing', 'completed', 'failed', 'cancelled')), 
	CONSTRAINT ck_submission_job_stage CHECK (stage IN ('uploaded', 'validating', 'accepted', 'preview_core', 'public_package', 'video', 'cleanup', 'complete')), 
	UNIQUE (upload_intent_id), 
	FOREIGN KEY(upload_intent_id) REFERENCES submission_upload_intents (id) ON DELETE CASCADE, 
	FOREIGN KEY(event_id) REFERENCES events (id) ON DELETE CASCADE, 
	FOREIGN KEY(user_id) REFERENCES users (id) ON DELETE CASCADE, 
	FOREIGN KEY(source_song_id) REFERENCES songs (id) ON DELETE CASCADE, 
	FOREIGN KEY(replace_submission_id) REFERENCES submissions (id) ON DELETE SET NULL, 
	FOREIGN KEY(result_submission_id) REFERENCES submissions (id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS ix_submission_jobs_status_schedule ON submission_processing_jobs (status, next_attempt_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_submission_jobs_active_replacement ON submission_processing_jobs (replace_submission_id) WHERE status IN ('queued', 'processing') AND replace_submission_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_submission_jobs_event_user ON submission_processing_jobs (event_id, user_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_submission_jobs_active_song_target ON submission_processing_jobs (event_id, user_id, source_song_id) WHERE status IN ('queued', 'processing') AND source_song_id IS NOT NULL AND replace_submission_id IS NULL;
CREATE TABLE IF NOT EXISTS "event_settings" (
	id INTEGER NOT NULL, 
	event_id INTEGER NOT NULL, 
	participant_song_limit INTEGER NOT NULL, 
	audience_song_limit INTEGER NOT NULL, 
	draw_songs_per_participant INTEGER NOT NULL, 
	true_love_vote_limit_below_14 INTEGER NOT NULL, 
	true_love_vote_limit_at_least_14 INTEGER NOT NULL, 
	funny_vote_limit INTEGER NOT NULL, 
	announcement_text TEXT NOT NULL, 
	guess_chart_metadata_version INTEGER NOT NULL, 
	phase_mode VARCHAR(10) NOT NULL, 
	manual_phase VARCHAR(30), 
	created_at DATETIME NOT NULL, 
	updated_at DATETIME NOT NULL, 
	PRIMARY KEY (id), 
	FOREIGN KEY(event_id) REFERENCES events (id) ON DELETE CASCADE, 
	UNIQUE (event_id)
);
