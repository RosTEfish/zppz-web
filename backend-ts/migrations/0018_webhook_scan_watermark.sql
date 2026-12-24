ALTER TABLE webhook_system_states ADD COLUMN last_publication_scan_at DATETIME;
ALTER TABLE webhook_system_states ADD COLUMN last_visibility_key VARCHAR(64);
