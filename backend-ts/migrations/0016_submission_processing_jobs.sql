ALTER TABLE submissions ADD COLUMN public_package_status VARCHAR(20) NOT NULL DEFAULT 'processing';
ALTER TABLE submissions ADD COLUMN public_package_message VARCHAR(500) NOT NULL DEFAULT '';
UPDATE submissions SET public_package_status = CASE WHEN public_storage_path IS NOT NULL THEN 'ready' ELSE 'failed' END;
ALTER TABLE preview_bundles ADD COLUMN video_status VARCHAR(20) NOT NULL DEFAULT 'none';
ALTER TABLE preview_bundles ADD COLUMN video_error_message VARCHAR(500) NOT NULL DEFAULT '';
UPDATE preview_bundles SET video_status = CASE WHEN video_key IS NOT NULL THEN 'ready' ELSE 'none' END;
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
CREATE INDEX IF NOT EXISTS ix_submission_jobs_event_user ON submission_processing_jobs (event_id, user_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_submission_jobs_active_song_target ON submission_processing_jobs (event_id, user_id, source_song_id) WHERE status IN ('queued', 'processing') AND source_song_id IS NOT NULL AND replace_submission_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_submission_jobs_active_replacement ON submission_processing_jobs (replace_submission_id) WHERE status IN ('queued', 'processing') AND replace_submission_id IS NOT NULL;
INSERT INTO submission_processing_jobs
(id, upload_intent_id, event_id, user_id, job_type, source_song_id,
replace_submission_id, result_submission_id, source_storage_path,
source_version, status, stage, attempts, error_code, error_message,
stage_timings_json, created_at, updated_at)
SELECT id, id, event_id, user_id, 'upload', source_song_id,
replace_submission_id, result_submission_id, object_key, '', 'queued',
'uploaded', 0, '', '', '{}', created_at, updated_at
FROM submission_upload_intents
WHERE status = 'processing' AND result_submission_id IS NULL
AND NOT EXISTS (SELECT 1 FROM submission_processing_jobs jobs
WHERE jobs.upload_intent_id = submission_upload_intents.id);
INSERT INTO submission_processing_jobs
(id, upload_intent_id, event_id, user_id, job_type, source_song_id,
replace_submission_id, result_submission_id, source_storage_path,
source_version, status, stage, attempts, error_code, error_message,
stage_timings_json, created_at, updated_at)
SELECT intents.id, intents.id, intents.event_id, intents.user_id,
'resources_rebuild', intents.source_song_id, submissions.id, submissions.id,
submissions.storage_path, '', 'queued', 'accepted', 0, '', '', '{}',
intents.created_at, intents.updated_at
FROM submission_upload_intents intents
JOIN submissions ON submissions.id = intents.result_submission_id
WHERE intents.status = 'processing' AND intents.result_submission_id IS NOT NULL
AND NOT EXISTS (SELECT 1 FROM submission_processing_jobs jobs
WHERE jobs.upload_intent_id = intents.id);
UPDATE submission_upload_intents SET status = 'uploaded' WHERE status = 'processing';
