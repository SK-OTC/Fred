-- A server-wide time zone for recordings (2026-11-29): /recording setup name:Default timezone:<zone>. It is used when the recording
-- has no zone of its own: not a scheduled meeting's zone, and its starter never ran /set-timezone. NULL = not set (UTC).
ALTER TABLE transcript_settings ADD COLUMN timezone TEXT;
