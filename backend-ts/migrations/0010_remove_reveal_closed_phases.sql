DELETE FROM event_phases WHERE phase IN ('reveal', 'closed');
UPDATE event_settings
SET phase_mode = 'auto', manual_phase = NULL
WHERE manual_phase IN ('reveal', 'closed');
