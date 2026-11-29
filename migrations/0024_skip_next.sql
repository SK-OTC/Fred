-- /cancel-meeting apply_to:next (2026-11-29): cancel only the next meeting of a repeating series; the series goes on.
--   gcal_skip_start_at  the series' own start time (unix seconds) of the skipped occurrence, while the next Google Calendar sync
--                       still has to cancel that one occurrence of the Google event. NULL = nothing to cancel on Google.
ALTER TABLE meetings ADD COLUMN gcal_skip_start_at INTEGER;
