CREATE INDEX IF NOT EXISTS ix_songs_event_submitter ON songs (event_id, submitted_by_id);
CREATE INDEX IF NOT EXISTS ix_draw_assignments_event_assignee_status ON draw_assignments (event_id, assigned_to_id, status);
CREATE INDEX IF NOT EXISTS ix_submissions_event_user_track ON submissions (event_id, user_id, track);
CREATE INDEX IF NOT EXISTS ix_guess_charts_event_source ON guess_charts (event_id, source_submission_type, source_submission_id);
CREATE INDEX IF NOT EXISTS ix_guess_votes_user_type ON guess_votes (user_id, vote_type);
CREATE INDEX IF NOT EXISTS ix_guess_comments_chart_created ON guess_comments (chart_id, created_at);
