-- The Default recording setup no longer posts in channels (2026-11-29): a recording that uses it sends the transcript file, the
-- summary and its link in a private message to the person who started it (for a scheduled meeting: the meeting's creator).
-- Named setups keep posting in their own channels.
--
-- Until now a named setup's blank channel was filled from the Default's channel (withDefaults). So that no named setup changes
-- where it posts, the Default's channels are first copied into the named setups' blank ones, then cleared on the Default.
UPDATE named_recording_setups
   SET private_channel_id = (SELECT d.private_channel_id FROM named_recording_setups d
                              WHERE d.guild_id = named_recording_setups.guild_id AND d.name_key = 'default')
 WHERE name_key != 'default'
   AND private_channel_id IS NULL
   AND EXISTS (SELECT 1 FROM named_recording_setups d
                WHERE d.guild_id = named_recording_setups.guild_id AND d.name_key = 'default' AND d.private_channel_id IS NOT NULL);

UPDATE named_recording_setups
   SET summary_channel_id = (SELECT d.summary_channel_id FROM named_recording_setups d
                              WHERE d.guild_id = named_recording_setups.guild_id AND d.name_key = 'default')
 WHERE name_key != 'default'
   AND summary_channel_id IS NULL
   AND EXISTS (SELECT 1 FROM named_recording_setups d
                WHERE d.guild_id = named_recording_setups.guild_id AND d.name_key = 'default' AND d.summary_channel_id IS NOT NULL);

UPDATE named_recording_setups SET private_channel_id = NULL, summary_channel_id = NULL, link_channel_id = NULL
 WHERE name_key = 'default' AND (private_channel_id IS NOT NULL OR summary_channel_id IS NOT NULL OR link_channel_id IS NOT NULL);
