UPDATE event_settings
SET phase_mode = 'manual',
    manual_phase = CASE
      WHEN submissions_open = 1 THEN 'submission_1'
      WHEN guess_game_open_at IS NOT NULL AND guess_game_open_at <= CURRENT_TIMESTAMP THEN 'guess'
      ELSE 'registration'
    END
WHERE NOT EXISTS (
        SELECT 1 FROM event_phases WHERE event_phases.event_id = event_settings.event_id
      )
  AND NOT (
        phase_mode = 'manual'
        AND manual_phase IN ('registration', 'draw', 'submission_1', 'swap', 'submission_2', 'guess', 'reveal', 'closed')
      );
