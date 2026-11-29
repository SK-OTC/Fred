-- Two more repeat choices (2026-11-29): 'daily' (every day) and 'weekdays' (Monday to Friday), both at the same local time in
-- the meeting's time zone, like 'weekly'. SQLite cannot change a CHECK constraint in place, so meetings and presets are rebuilt
-- with the same columns, in the same order, and every row is copied with its id.
--
-- jobs.meeting_id REFERENCES meetings ON DELETE CASCADE, and D1 enforces foreign keys: dropping the old meetings table would
-- delete every pending reminder and start message. So the jobs are copied aside first and put back afterwards, unchanged.
-- The AUTOINCREMENT counters are carried over too, so an id that belonged to a deleted meeting or preset is never handed out again.

CREATE TABLE _jobs_backup AS SELECT * FROM jobs;
CREATE TABLE _seq_backup AS SELECT name, seq FROM sqlite_sequence WHERE name IN ('meetings', 'presets');

-- ---------- meetings ----------
CREATE TABLE meetings_new (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id         TEXT NOT NULL,
  name             TEXT NOT NULL,
  name_key         TEXT NOT NULL,            -- lowercased, whitespace-collapsed name
  channel_id       TEXT NOT NULL,            -- where reminders are posted
  location         TEXT,
  timezone         TEXT NOT NULL,            -- IANA zone; repeats keep this wall-clock time
  start_at         INTEGER NOT NULL,
  reminder_minutes INTEGER NOT NULL DEFAULT 15,
  repeat           TEXT NOT NULL DEFAULT 'none' CHECK (repeat IN ('none', 'weekly', 'daily', 'weekdays')),
  role_id          TEXT,
  created_by       TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'cancelled', 'done')),
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  duration_min INTEGER NOT NULL DEFAULT 60,
  guest_team_key TEXT,
  gcal_owner_id TEXT,
  gcal_event_id TEXT,
  gcal_created INTEGER NOT NULL DEFAULT 0,
  gcal_dirty INTEGER NOT NULL DEFAULT 0,
  gcal_version INTEGER NOT NULL DEFAULT 0,
  gcal_attempts INTEGER NOT NULL DEFAULT 0,
  gcal_run_after INTEGER NOT NULL DEFAULT 0,
  gcal_error TEXT,
  meet_link TEXT,
  gcal_followup_app_id TEXT,
  gcal_followup_token TEXT,
  gcal_followup_expires INTEGER,
  gcal_meet INTEGER NOT NULL DEFAULT 1,
  gcal_provider TEXT CHECK (gcal_provider IS NULL OR gcal_provider = 'oauth'),
  recording_setup TEXT
);
INSERT INTO meetings_new (id, guild_id, name, name_key, channel_id, location, timezone, start_at, reminder_minutes, repeat, role_id,
  created_by, status, created_at, updated_at, duration_min, guest_team_key, gcal_owner_id, gcal_event_id, gcal_created, gcal_dirty,
  gcal_version, gcal_attempts, gcal_run_after, gcal_error, meet_link, gcal_followup_app_id, gcal_followup_token, gcal_followup_expires,
  gcal_meet, gcal_provider, recording_setup)
SELECT id, guild_id, name, name_key, channel_id, location, timezone, start_at, reminder_minutes, repeat, role_id,
  created_by, status, created_at, updated_at, duration_min, guest_team_key, gcal_owner_id, gcal_event_id, gcal_created, gcal_dirty,
  gcal_version, gcal_attempts, gcal_run_after, gcal_error, meet_link, gcal_followup_app_id, gcal_followup_token, gcal_followup_expires,
  gcal_meet, gcal_provider, recording_setup
FROM meetings;
DROP TABLE meetings; -- with foreign keys on, this also deletes every job (they are in _jobs_backup)
ALTER TABLE meetings_new RENAME TO meetings;
CREATE UNIQUE INDEX meetings_guild_name_active ON meetings (guild_id, name_key) WHERE status = 'active';
CREATE INDEX meetings_gcal_pending ON meetings (gcal_run_after) WHERE gcal_dirty = 1;

-- ---------- presets ----------
CREATE TABLE presets_new (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id         TEXT NOT NULL,
  name             TEXT NOT NULL,
  name_key         TEXT NOT NULL,            -- lowercased, whitespace-collapsed name
  channel_id       TEXT,                     -- NULL = the channel the command is run in
  location         TEXT,
  timezone         TEXT,                     -- NULL = the person's saved timezone
  default_time     TEXT,                     -- local "HH:MM", NULL = time must be given each time
  reminder_minutes INTEGER NOT NULL DEFAULT 15,
  repeat           TEXT NOT NULL DEFAULT 'none' CHECK (repeat IN ('none', 'weekly', 'daily', 'weekdays')),
  role_id          TEXT,
  created_by       TEXT NOT NULL,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  duration_min INTEGER,
  guest_team_key TEXT,
  calendar INTEGER NOT NULL DEFAULT 1,
  gcal_meet INTEGER NOT NULL DEFAULT 1,
  recording_setup TEXT,
  UNIQUE (guild_id, name_key)
);
INSERT INTO presets_new (id, guild_id, name, name_key, channel_id, location, timezone, default_time, reminder_minutes, repeat, role_id,
  created_by, created_at, updated_at, duration_min, guest_team_key, calendar, gcal_meet, recording_setup)
SELECT id, guild_id, name, name_key, channel_id, location, timezone, default_time, reminder_minutes, repeat, role_id,
  created_by, created_at, updated_at, duration_min, guest_team_key, calendar, gcal_meet, recording_setup
FROM presets;
DROP TABLE presets;
ALTER TABLE presets_new RENAME TO presets;

-- ---------- put the jobs and the counters back ----------
INSERT INTO jobs (id, meeting_id, kind, fire_at, status, attempts, run_after, lease_until, last_error)
SELECT id, meeting_id, kind, fire_at, status, attempts, run_after, lease_until, last_error
FROM _jobs_backup
WHERE id NOT IN (SELECT id FROM jobs); -- where foreign keys were off nothing was deleted, so nothing is doubled
DROP TABLE _jobs_backup;

UPDATE sqlite_sequence SET seq = MAX(seq, (SELECT b.seq FROM _seq_backup b WHERE b.name = sqlite_sequence.name))
 WHERE name IN (SELECT name FROM _seq_backup);
INSERT INTO sqlite_sequence (name, seq) SELECT name, seq FROM _seq_backup WHERE name NOT IN (SELECT name FROM sqlite_sequence);
DROP TABLE _seq_backup;
