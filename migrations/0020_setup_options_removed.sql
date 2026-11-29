-- Three options were removed from /recording setup (2026-11-25 and 2026-11-26). The columns stay, no longer used:
--   save          saving is always on: every transcript and summary is kept, with its private web page, editor and question box.
--                 A server that had turned it off gets it back on (always 1).
--   audio         recordings started from Discord never post the audio files. Setups that had it on are turned off (always 0).
--   link_channel  no separate "recording is ready" link is posted (the summary channel already announces a finished meeting).
--                 Saved link channels are cleared (always NULL).
UPDATE transcript_settings SET save = 1 WHERE save != 1;
UPDATE named_recording_setups SET audio = 0 WHERE audio != 0;
UPDATE named_recording_setups SET link_channel_id = NULL WHERE link_channel_id IS NOT NULL;
