CREATE TABLE IF NOT EXISTS ban_imports (
	id INTEGER NOT NULL,
	file_name VARCHAR(255) NOT NULL,
	file_sha256 VARCHAR(64) NOT NULL,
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
