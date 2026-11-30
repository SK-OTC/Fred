-- A third kind of job (2026-11-30): 'record' fires RECORD_LEAD_SEC (2 minutes) before a meeting whose location is a Discord voice
-- channel link, so the recorder is in the call when the meeting starts instead of a minute or two after. It posts nothing; the
-- start message still reports the recording. SQLite cannot change a CHECK constraint in place, so jobs is rebuilt with the same
-- columns, in the same order, and every row is copied with its id. Nothing references jobs, so nothing else is touched.
-- The AUTOINCREMENT counter is carried over too, so an id that belonged to a pruned job is never handed out again.

CREATE TABLE _seq_backup AS SELECT name, seq FROM sqlite_sequence WHERE name = 'jobs';

CREATE TABLE jobs_new (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  meeting_id  INTEGER NOT NULL REFERENCES meetings (id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('reminder', 'start', 'record')),
  fire_at     INTEGER NOT NULL,              -- intended send time (unix seconds)
  status      TEXT NOT NULL DEFAULT 'pending'
              CHECK (status IN ('pending', 'sending', 'sent', 'skipped', 'failed')),
  attempts    INTEGER NOT NULL DEFAULT 0,
  run_after   INTEGER NOT NULL,              -- earliest time to try (moves forward on retry)
  lease_until INTEGER,                       -- set while 'sending'; expired lease = crashed worker
  last_error  TEXT,
  UNIQUE (meeting_id, kind, fire_at)
);

INSERT INTO jobs_new (id, meeting_id, kind, fire_at, status, attempts, run_after, lease_until, last_error)
SELECT id, meeting_id, kind, fire_at, status, attempts, run_after, lease_until, last_error FROM jobs;

DROP TABLE jobs;
ALTER TABLE jobs_new RENAME TO jobs;
CREATE INDEX jobs_due ON jobs (status, run_after);

UPDATE sqlite_sequence SET seq = MAX(seq, (SELECT b.seq FROM _seq_backup b WHERE b.name = 'jobs')) WHERE name = 'jobs'
  AND EXISTS (SELECT 1 FROM _seq_backup);
INSERT INTO sqlite_sequence (name, seq) SELECT name, seq FROM _seq_backup WHERE name NOT IN (SELECT name FROM sqlite_sequence);
DROP TABLE _seq_backup;
