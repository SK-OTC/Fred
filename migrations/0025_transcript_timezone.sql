-- Recordings shown in the meeting's time zone (2026-11-29): the web page shows a transcript's date in the zone its recording used
-- (the scheduled meeting's zone, else the /set-timezone of whoever started it, else UTC). Older transcripts stay in UTC.
ALTER TABLE transcripts ADD COLUMN timezone TEXT NOT NULL DEFAULT 'UTC';
