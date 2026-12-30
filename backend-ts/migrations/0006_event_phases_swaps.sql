ALTER TABLE submissions ADD COLUMN public_storage_path VARCHAR(500);
ALTER TABLE submissions ADD COLUMN public_file_size INTEGER;
ALTER TABLE submissions ADD COLUMN track_duration_seconds FLOAT;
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
CREATE TABLE IF NOT EXISTS swap_rounds (
	id INTEGER NOT NULL,
	event_id INTEGER NOT NULL,
	round_number INTEGER NOT NULL,
	starts_at DATETIME NOT NULL,
	ends_at DATETIME NOT NULL,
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
