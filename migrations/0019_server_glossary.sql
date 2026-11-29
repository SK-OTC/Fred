-- The voice channel allowlist (/recording voice-channel) is gone: the bot records any voice channel it is allowed to join in
-- Discord's own permissions. The settings that lived on each allowed voice channel move to the whole server:
--   glossary and language  -> here, set with /recording setup name:Default (like save and post)
--   transcript heading     -> the voice channel's own name (the recorder reads it)
--   audio backup channel   -> dropped (a recording setup's `audio` option keeps the audio)
-- The recording_setups table is left in place, unread, so nothing is lost if this is ever rolled back.

ALTER TABLE transcript_settings ADD COLUMN glossary TEXT NOT NULL DEFAULT '';
ALTER TABLE transcript_settings ADD COLUMN language TEXT NOT NULL DEFAULT 'en';

-- A server that had allowed voice channels but never changed save/post gets a row with the defaults (save on, post on).
INSERT INTO transcript_settings (guild_id, save, post, destination_channel_id, updated_by, updated_at)
SELECT DISTINCT guild_id, 1, 1, NULL, 'migration 0019', CAST(strftime('%s', 'now') AS INTEGER)
FROM recording_setups
WHERE guild_id NOT IN (SELECT guild_id FROM transcript_settings);

-- Each server's glossaries are merged: every distinct one, joined with commas (a glossary is already a comma-separated list).
-- The language is the one most of its voice channels used (English wins a tie).
UPDATE transcript_settings
SET glossary = COALESCE((SELECT group_concat(DISTINCT r.glossary) FROM recording_setups r WHERE r.guild_id = transcript_settings.guild_id AND r.glossary != ''), ''),
    language = COALESCE((SELECT r.language FROM recording_setups r WHERE r.guild_id = transcript_settings.guild_id AND r.language != ''
                         GROUP BY r.language ORDER BY COUNT(*) DESC, r.language = 'en' DESC LIMIT 1), 'en')
WHERE guild_id IN (SELECT guild_id FROM recording_setups);
