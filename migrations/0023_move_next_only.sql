-- /update-meeting apply_to:next (2026-11-29): move only the next meeting of a repeating series; the ones after it keep their time.
--   regular_start_at    the series' own time for that occurrence, while start_at holds the moved time. NULL = not moved (start_at is
--                       the series time). Cleared when the moved meeting has happened, or when the whole series is changed.
--   gcal_instance_move  1 = the next Google Calendar sync moves that one occurrence of the Google event (not the series).
ALTER TABLE meetings ADD COLUMN regular_start_at INTEGER;
ALTER TABLE meetings ADD COLUMN gcal_instance_move INTEGER NOT NULL DEFAULT 0;
