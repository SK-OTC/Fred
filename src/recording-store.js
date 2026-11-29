// Database access for recording sessions and stored transcripts. Every query uses bound parameters.
import { chunkTranscript } from './chunk.js';
import { isDefaultChoice } from './named-setups.js';

export const SESSION_ID_RE = /^[A-Za-z0-9_-]{4,40}$/;
export const TRANSCRIPT_ID_RE = /^[abcdefghjkmnpqrstuvwxyz23456789]{6}$/; // the recorder's alphabet (no look-alikes)

const ROWS_PER_INSERT = 30; // 3 values per row = 90, under D1's limit of 100 bound values per statement

// ---------- sessions ----------

export async function getSession(db, id) {
  return (await db.prepare('SELECT * FROM recording_sessions WHERE id = ?').bind(id).first()) ?? null;
}

/**
 * The recorder asks "should I stop?" every 15 seconds. The first answer also tells us the job is alive,
 * so a session still marked 'starting' becomes 'running'. Only that first call writes; the rest only read.
 */
export async function readStopFlag(db, id, nowSec) {
  const row = await db.prepare('SELECT status, stop_flag FROM recording_sessions WHERE id = ?').bind(id).first();
  if (!row) return false;
  if (row.status === 'starting') {
    await db
      .prepare("UPDATE recording_sessions SET status = 'running', updated_at = ? WHERE id = ? AND status = 'starting'")
      .bind(nowSec, id)
      .run();
  }
  return row.stop_flag === 1;
}

const LIVE = "('starting', 'running')";
export const STALE_STARTING_SEC = 20 * 60; // the job never reported in (queue + start-up is normally under a minute or two)
export const STALE_RUNNING_SEC = 6 * 3600; // longer than the workflow's 345 minute limit, so the job is certainly gone

/**
 * A crashed or cancelled job would otherwise keep its channel "being recorded" for ever, because the database allows
 * one live session per voice channel. Marks sessions that are too old to still be alive as failed.
 */
export async function failStaleSessions(db, guildId, nowSec) {
  await db
    .prepare(
      `UPDATE recording_sessions SET status = 'failed', error = 'the recorder never finished', updated_at = ?
       WHERE guild_id = ? AND ((status = 'starting' AND created_at < ?) OR (status = 'running' AND created_at < ?))`,
    )
    .bind(nowSec, guildId, nowSec - STALE_STARTING_SEC, nowSec - STALE_RUNNING_SEC)
    .run();
}

/** Live (starting or running) sessions in a server, optionally for one voice channel. */
export async function findLiveSessions(db, guildId, channelId = null) {
  const sql = `SELECT * FROM recording_sessions WHERE guild_id = ? AND status IN ${LIVE}${channelId ? ' AND voice_channel_id = ?' : ''} ORDER BY created_at`;
  const stmt = db.prepare(sql).bind(...(channelId ? [guildId, channelId] : [guildId]));
  return (await stmt.all()).results;
}

/**
 * Creates a session. { ok: false, conflict: true } when that voice channel already has a live one, or (for a scheduled meeting) when
 * this occurrence of the meeting already has a session (`meetingFireAt`: the database allows one per occurrence).
 * `routing` is the named setup's channels, fixed for the life of the session (see sessionRouting in src/named-setups.js).
 */
export async function createSession(db, { id, channelId, guildId, startedBy, meetingId = null, startChannelId = null, meetingFireAt = null, routing = null }, nowSec) {
  const r = routing ?? {};
  try {
    await db
      .prepare(
        `INSERT INTO recording_sessions (id, voice_channel_id, guild_id, started_by, meeting_id, start_channel_id, status, created_at, updated_at,
           meeting_fire_at, setup_name, private_channel_id, summary_channel_id, link_channel_id, audio_channel_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(id, channelId, guildId, startedBy, meetingId, startChannelId, 'starting', nowSec, nowSec, meetingFireAt, r.setupName ?? null, r.privateChannelId ?? null, r.summaryChannelId ?? null, r.linkChannelId ?? null, r.audioChannelId ?? null)
      .run();
    return { ok: true };
  } catch (e) {
    if (/UNIQUE constraint failed/i.test(String(e?.message ?? ''))) return { ok: false, conflict: true };
    throw e;
  }
}

/** The session already made for one occurrence of a scheduled meeting (by its start time), or null. */
export async function findSessionForOccurrence(db, meetingId, fireAt) {
  return (await db.prepare('SELECT * FROM recording_sessions WHERE meeting_id = ? AND meeting_fire_at = ?').bind(meetingId, fireAt).first()) ?? null;
}

/** The session already made for one occurrence of a scheduled meeting (created at or after `sinceSec`), or null. */
export async function findSessionForMeeting(db, meetingId, sinceSec) {
  return (await db.prepare('SELECT * FROM recording_sessions WHERE meeting_id = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 1').bind(meetingId, sinceSec).first()) ?? null;
}

/** Asks the recorder to stop. It sees the flag on its next 15 second check. */
export async function requestStop(db, id, nowSec) {
  await db.prepare(`UPDATE recording_sessions SET stop_flag = 1, updated_at = ? WHERE id = ? AND status IN ${LIVE}`).bind(nowSec, id).run();
}

/** Ends a live session ('done' or 'failed'). Sessions that already ended are left alone. */
export async function endSession(db, id, status, error, nowSec) {
  const message = error ? String(error).slice(0, 300) : null;
  await db
    .prepare(`UPDATE recording_sessions SET status = ?, error = ?, updated_at = ? WHERE id = ? AND status IN ${LIVE}`)
    .bind(status, message, nowSec, id)
    .run();
}

// There is no voice channel allowlist any more (it was /recording voice-channel): the bot records any voice channel Discord lets it
// join. Its old table, recording_setups, is left in the database unread (migration 0019 moved its glossary and language here).

// ---------- post / glossary / language, per server (/recording setup name:Default); saving is always on ----------

export const DEFAULT_TRANSCRIPT_SETTINGS = { save: true, post: true, glossary: '', language: 'en', timezone: null, custom: false };

/**
 * The server's settings, or the defaults (save on, post on). Where things are posted is the recording setup's business; the old
 * destination_channel_id column was moved into the Default setup's private channel (migration 0017) and is no longer read.
 */
export async function getTranscriptSettings(db, guildId) {
  const row = await db.prepare('SELECT save, post, glossary, language, timezone FROM transcript_settings WHERE guild_id = ?').bind(guildId).first();
  if (!row) return { ...DEFAULT_TRANSCRIPT_SETTINGS };
  // Saving is always on (the save option was removed on 2026-11-25, migration 0020); the column is kept but no longer read.
  return { save: true, post: row.post === 1, glossary: row.glossary ?? '', language: row.language || 'en', timezone: row.timezone || null, custom: true };
}

/** Saves the whole-server settings. `s`: { post, glossary, language, timezone } (defaults: '', 'en', none). Saving is always on. */
export async function saveTranscriptSettings(db, guildId, s, userId, nowSec) {
  await db
    .prepare(
      `INSERT INTO transcript_settings (guild_id, save, post, destination_channel_id, glossary, language, timezone, updated_by, updated_at) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?)
       ON CONFLICT (guild_id) DO UPDATE SET save = excluded.save, post = excluded.post, destination_channel_id = NULL,
         glossary = excluded.glossary, language = excluded.language, timezone = excluded.timezone, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    )
    .bind(guildId, 1, s.post ? 1 : 0, String(s.glossary ?? ''), String(s.language || 'en'), s.timezone || null, String(userId), nowSec)
    .run();
}

/**
 * Where a recording's results go when its recording setup names no private channel. Pure.
 *   post off  -> nothing is posted to a channel
 *   post on   -> the channel where the recording was started (for a scheduled meeting: the meeting's channel)
 */
export function resolveTranscriptTarget({ settings, session }) {
  const post = settings.post;
  return { save: settings.save, post, channelId: post ? session?.start_channel_id || null : null };
}

/**
 * Every destination of one recording. Pure: the server's save/post and the session (which carries the recording setup's
 * channels, fixed when it started) decide.
 *   private  the transcript file: the recording setup's private channel, else the channel where the recording was started
 *   summary  the summary message and its link: the named setup's summary channel, else the private channel (as before: one channel)
 *   link     the "recording is ready" message: only when the named setup names a link channel that is not the private channel itself
 *   audio    the audio files: the named setup's private channel when its audio is on, else nowhere
 *   backup   always null now (the per-voice-channel backup channel was removed with the allowlist, migration 0019)
 * The Default setup (`setup_name` blank or "Default") never posts in a channel (the owner, 2026-11-29): `dmOnly` is true and the
 * recorder sends the transcript file, the summary and its link privately to the person who started the recording (for a scheduled
 * meeting: the meeting's creator; see dmRecipient in api.js). Named setups post in their channels.
 * With posting off (/recording setup name:Default post:False) no channel gets the transcript, summary or link: that server-wide choice wins
 * over every named setup. Nothing here ever moves private content to a channel that was not named for it.
 */
export function resolveRouting({ settings, session }) {
  const s = session ?? {};
  const dmOnly = isDefaultChoice(s.setup_name);
  const base = dmOnly ? { save: settings.save, post: false, channelId: null } : resolveTranscriptTarget({ settings, session });
  const privateId = base.post ? s.private_channel_id || base.channelId : null;
  const summaryId = base.post ? s.summary_channel_id || privateId : null;
  const linkId = base.post && s.link_channel_id && s.link_channel_id !== privateId ? s.link_channel_id : null;
  return {
    save: base.save,
    post: base.post,
    privateChannelId: privateId,
    summaryChannelId: summaryId,
    linkChannelId: linkId,
    audioChannelId: s.audio_channel_id || null,
    backupChannelId: null,
    setupName: s.setup_name || null,
    dmOnly,
  };
}

// ---------- summary edits (/t/<token>/admin) ----------

export const MAX_SUMMARY_EDIT_CHARS = 30_000;

/** The text from the edit form, made safe to keep: { ok: true, text } or { ok: false, reason } (a fixed message, never the text). */
export function cleanSummaryEdit(raw) {
  let out = '';
  for (const ch of String(raw ?? '').replace(/\r\n?/g, '\n')) {
    const c = ch.codePointAt(0);
    out += c < 32 && c !== 10 && c !== 9 ? ' ' : c === 127 ? ' ' : ch; // control characters become spaces; newlines and tabs stay
  }
  const text = out.trim();
  if (!text) return { ok: false, reason: 'The summary cannot be empty. To go back to the generated one, use "Restore the generated summary".' };
  if (text.length > MAX_SUMMARY_EDIT_CHARS) return { ok: false, reason: `The summary is too long (the limit is ${MAX_SUMMARY_EDIT_CHARS} characters).` };
  return { ok: true, text };
}

/**
 * Saves an edit. With `version` (the summary_version the editor started from) the save only happens if nobody else saved in
 * between: returns { ok: true, version } with the new version, or { ok: false, conflict: true } (nothing changed). Without
 * `version` (the plain form, which has no autosave) the edit is saved whatever the version.
 */
export async function saveSummaryEdit(db, transcriptId, text, nowSec, version = null) {
  const checked = Number.isInteger(version);
  // The new version comes back from the same statement (RETURNING). Reading it with a separate SELECT afterwards could pick up
  // a version another editor wrote in between, and this editor would then overwrite their text without a conflict.
  const row = await db
    .prepare(
      `UPDATE transcripts SET summary_edited = ?, summary_edited_at = ?, summary_version = summary_version + 1
       WHERE id = ?${checked ? ' AND summary_version = ?' : ''}
       RETURNING summary_version AS v`,
    )
    .bind(...[text, nowSec, transcriptId, ...(checked ? [version] : [])])
    .first();
  if (!row) return { ok: false, conflict: true };
  return { ok: true, version: Number(row.v) || 0 };
}

/** Goes back to the generated summary. Counts as a new version, so an editor still open on the old text cannot overwrite it. */
export async function clearSummaryEdit(db, transcriptId) {
  await db.prepare('UPDATE transcripts SET summary_edited = NULL, summary_edited_at = NULL, summary_version = summary_version + 1 WHERE id = ?').bind(transcriptId).run();
}

export async function deleteRecordingSetup(db, voiceChannelId, guildId) {
  const r = await db.prepare('DELETE FROM recording_setups WHERE voice_channel_id = ? AND guild_id = ?').bind(voiceChannelId, guildId).run();
  return (r.meta?.changes ?? 0) > 0;
}

export async function transcriptIdExists(db, id) {
  return (await db.prepare('SELECT 1 AS x FROM transcripts WHERE id = ?').bind(id).first()) !== null;
}

// ---------- transcripts ----------

/**
 * Stores one transcript, its chunks and (if the session is known) marks the session done, all in one
 * transaction: either everything is saved or nothing is. `t` is the validated payload.
 * Throws if the id already exists (a UNIQUE violation); the caller turns that into a 409.
 */
export async function saveTranscript(db, t, nowSec) {
  const chunks = chunkTranscript(t.transcript_text);
  const statements = [
    db
      .prepare(
        `INSERT INTO transcripts
           (id, session_id, guild_id, voice_channel_id, post_channel_id, transcript_message_id, summary_message_id,
            started_at, duration_sec, speakers, engine, language, summary_text, actions_text, created_at, glossary_fixes, timezone)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        t.id,
        t.session_id,
        t.guild_id,
        t.voice_channel_id,
        t.post_channel_id,
        t.transcript_message_id ?? '', // '' = the transcript was not posted to a channel (post off)
        t.summary_message_id,
        t.started_at,
        t.duration_sec,
        JSON.stringify(t.speakers),
        t.engine,
        t.language,
        t.summary_text,
        t.actions_text,
        nowSec,
        t.glossary_fixes?.length ? JSON.stringify(t.glossary_fixes) : null,
        t.timezone || 'UTC',
      ),
  ];
  for (let i = 0; i < chunks.length; i += ROWS_PER_INSERT) {
    const slice = chunks.slice(i, i + ROWS_PER_INSERT);
    const values = slice.map(() => '(?, ?, ?)').join(', ');
    const params = slice.flatMap((text, j) => [t.id, i + j, text]);
    statements.push(db.prepare(`INSERT INTO transcript_chunks (transcript_id, seq, text) VALUES ${values}`).bind(...params));
  }
  if (t.session_id) {
    statements.push(
      db
        .prepare("UPDATE recording_sessions SET status = 'done', updated_at = ? WHERE id = ? AND status IN ('starting', 'running')")
        .bind(nowSec, t.session_id),
    );
  }
  await db.batch(statements);
  return { chunks: chunks.length };
}
