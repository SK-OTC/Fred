// Recordings shown in the meeting's time zone (2026-11-29): the Worker sends the zone with the session's settings (the scheduled
// meeting's zone, else the starter's /set-timezone, else UTC); the transcript header, its Discord heading, the summary's date and
// calendar, and the web page all use it. Migration 0025 keeps it with the transcript.
import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { createFakeDiscord, createTestDb } from './helpers/d1.js';
import { localStamp, safeTimeZone, zoneLabel } from '../src/time.js';
import { setUserTimezone } from '../src/store.js';
import { getTranscriptSettings, saveTranscriptSettings } from '../src/recording-store.js';
import { handleInteraction } from '../src/commands.js';
import { dateTable, meetingDay } from '../pipeline/dates.mjs';
import { contextBlock } from '../pipeline/prompts.mjs';
import { buildHeader } from '../pipeline/transcript.mjs';
import { parseSessionConfig } from '../recorder/config.mjs';

const NOW = Math.floor(Date.UTC(2026, 10, 19, 12, 0, 0) / 1000);
const SECRET = 'test-shared-secret-value';
const GUILD = '222222222222222222';
const VC = '111111111111111111';
const STARTER = '700000000000000001';
const LATE = '2026-11-19T21:30:00.000Z'; // Thursday 21:30 UTC = Friday 02:30 in Karachi (UTC+5)
const LATE_MS = Date.parse(LATE);

test('zoneLabel / localStamp / safeTimeZone: the zone in words, with its offset at that moment', () => {
  assert.equal(zoneLabel(LATE_MS, 'Asia/Karachi'), 'Asia/Karachi, UTC+5');
  assert.equal(zoneLabel(LATE_MS, 'Asia/Kolkata'), 'Asia/Kolkata, UTC+5:30');
  assert.equal(zoneLabel(LATE_MS, 'America/New_York'), 'America/New_York, UTC-5');
  assert.equal(zoneLabel(Date.UTC(2026, 6, 1), 'America/New_York'), 'America/New_York, UTC-4', 'summer time shows its own offset');
  assert.equal(zoneLabel(LATE_MS, '+03:00'), 'UTC+03:00');
  assert.equal(zoneLabel(LATE_MS, 'Europe/London'), 'Europe/London, UTC');
  for (const bad of ['UTC', '', null, undefined, 'Not/AZone', 'x'.repeat(80)]) assert.equal(zoneLabel(LATE_MS, bad), 'UTC', String(bad));
  assert.equal(localStamp(LATE_MS, 'Asia/Karachi'), '2026-11-20 02:30');
  assert.equal(localStamp(LATE_MS, 'UTC'), '2026-11-19 21:30');
  assert.equal(safeTimeZone('Asia/Karachi'), 'Asia/Karachi');
  assert.equal(safeTimeZone('Mars/Olympus'), 'UTC');
});

test('the summary is given the meeting\'s LOCAL date and calendar (a late-evening UTC meeting is the next day in Karachi)', () => {
  assert.equal(meetingDay(LATE, 'Asia/Karachi').toISOString().slice(0, 10), '2026-11-20');
  assert.equal(meetingDay(LATE).toISOString().slice(0, 10), '2026-11-19', 'UTC when no zone is given, as before');
  assert.match(dateTable(LATE, 'Asia/Karachi'), /^today = Friday 20 November; tomorrow = Saturday 21 November; Sunday 22 November/);
  const block = contextBlock({ startedAt: LATE, timezone: 'Asia/Karachi' });
  assert.match(block, /- Date: Friday 20 November 2026 \(Asia\/Karachi, UTC\+5\)\./);
  assert.match(contextBlock({ startedAt: LATE }), /- Date: Thursday 19 November 2026 \(UTC\)\./);
});

test('the transcript header shows the local start time and the zone', () => {
  const header = buildHeader({ startedAt: LATE, timezone: 'Asia/Karachi', lengthSec: 60, speakers: [], names: {}, engines: [] });
  assert.match(header, /Recorded: 2026-11-20 02:30 \(Asia\/Karachi, UTC\+5\), length 00:01:00/);
  assert.match(buildHeader({ startedAt: LATE, lengthSec: 60, speakers: [], names: {}, engines: [] }), /Recorded: 2026-11-19 21:30 \(UTC\)/);
});

test('the recorder keeps a valid zone from the Worker, and falls back to UTC for a missing or unknown one', () => {
  const team = { voiceChannelId: VC, name: 'Design', transcriptChannelId: '333333333333333333', save: true, post: true };
  const env = { DISCORD_TOKEN: 't', CHANNEL_ID: VC };
  assert.equal(parseSessionConfig(env, { ...team, timezone: 'Asia/Karachi' }).team.timezone, 'Asia/Karachi');
  assert.equal(parseSessionConfig(env, { ...team, timezone: 'Nowhere/Land' }).team.timezone, 'UTC');
  assert.equal(parseSessionConfig(env, team).team.timezone, 'UTC');
});

// ---------- the Worker: which zone, and the web page ----------

function setup() {
  const db = createTestDb();
  const env = { DB: db, WORKER_SHARED_SECRET: SECRET };
  const waits = [];
  const ctx = { waitUntil: (p) => waits.push(p) };
  const send = async (path, { method = 'GET', body } = {}) => {
    const realNow = Date.now;
    Date.now = () => NOW * 1000;
    try {
      const res = await worker.fetch(new Request(`https://worker.example${path}`, { method, headers: { Authorization: `Bearer ${SECRET}` }, body }), env, ctx);
      await Promise.all(waits.splice(0));
      return res;
    } finally {
      Date.now = realNow;
    }
  };
  // one live recording per voice channel: earlier test sessions are ended first
  const session = (id, { startedBy = STARTER, meetingId = null } = {}) => {
    db.sql(`UPDATE recording_sessions SET status = 'done'`);
    db.sql(`INSERT INTO recording_sessions (id, voice_channel_id, guild_id, started_by, meeting_id, status, created_at, updated_at) VALUES ('${id}', '${VC}', '${GUILD}', '${startedBy}', ${meetingId ?? 'NULL'}, 'running', ${NOW}, ${NOW})`);
  };
  const meeting = (tz, guild = GUILD) => {
    db.sql(`INSERT INTO meetings (guild_id, name, name_key, channel_id, timezone, start_at, created_by, created_at, updated_at, repeat) VALUES ('${guild}', 'Sync ${tz}', 'sync ${tz.toLowerCase()}', '333333333333333333', '${tz}', ${NOW}, '${STARTER}', ${NOW}, ${NOW}, 'none')`);
    return db.sql('SELECT MAX(id) AS id FROM meetings')[0].id;
  };
  const zoneOf = async (id) => (await (await send(`/api/sessions/${id}/config`)).json()).timezone;
  return { db, send, session, meeting, zoneOf };
}

test('config: a scheduled meeting\'s own zone; else the starter\'s /set-timezone; else UTC', async () => {
  const t = setup();
  t.session('sessmeet0001', { startedBy: 'scheduled', meetingId: t.meeting('America/Chicago') });
  assert.equal(await t.zoneOf('sessmeet0001'), 'America/Chicago');

  await setUserTimezone(t.db, STARTER, 'Asia/Karachi', NOW);
  t.session('sessuser0001');
  assert.equal(await t.zoneOf('sessuser0001'), 'Asia/Karachi');

  t.session('sessboth0001', { meetingId: t.meeting('Europe/Paris') });
  assert.equal(await t.zoneOf('sessboth0001'), 'Europe/Paris', 'the meeting\'s zone wins over the starter\'s');

  t.session('sessnone0001', { startedBy: '700000000000000009' });
  assert.equal(await t.zoneOf('sessnone0001'), 'UTC');

  t.session('sessothr0001', { startedBy: 'scheduled', meetingId: t.meeting('Asia/Tokyo', '999999999999999999') });
  assert.equal(await t.zoneOf('sessothr0001'), 'UTC', 'a meeting from another server is never used');

  // the server-wide zone (/recording setup name:Default timezone:) comes after the meeting's and the starter's own
  await saveTranscriptSettings(t.db, GUILD, { post: true, timezone: 'Europe/Berlin' }, STARTER, NOW);
  t.session('sessserv0001', { startedBy: '700000000000000009' });
  assert.equal(await t.zoneOf('sessserv0001'), 'Europe/Berlin', 'nobody set one: the server\'s');
  t.session('sessserv0002');
  assert.equal(await t.zoneOf('sessserv0002'), 'Asia/Karachi', 'the starter\'s /set-timezone wins over the server\'s');
  t.session('sessserv0003', { startedBy: 'scheduled', meetingId: t.meeting('America/Denver') });
  assert.equal(await t.zoneOf('sessserv0003'), 'America/Denver', 'the meeting\'s wins over both');
});

// ---------- /recording setup name:Default timezone: ----------

const MANAGE = '32';
const recSetup = (opts, perms = MANAGE) => ({
  type: 2, guild_id: GUILD, channel_id: '333333333333333333', application_id: 'app1', token: 'tok',
  member: { user: { id: STARTER }, permissions: perms },
  data: { name: 'recording', options: [{ name: 'setup', type: 1, options: Object.entries(opts).map(([name, value]) => ({ name, value, type: typeof value === 'boolean' ? 5 : 3 })) }] },
});

test('/recording setup name:Default timezone: sets the server-wide zone (canonical name), shows it, and clear:timezone removes it', async () => {
  const db = createTestDb();
  const run = (opts, perms) => handleInteraction(recSetup(opts, perms), { db, discord: createFakeDiscord(), nowSec: NOW });

  const shown = await run({ name: 'Default' });
  assert.match(shown.data.content, /Time zone \(whole server\): not set \(UTC\)\. Recordings show dates and times in the meeting's own zone, else the starter's `\/set-timezone`, else this one\./);

  const saved = await run({ name: 'Default', timezone: 'asia/karachi' });
  assert.match(saved.data.content, /Time zone \(whole server\): \*\*Asia\/Karachi\*\*/);
  assert.equal((await getTranscriptSettings(db, GUILD)).timezone, 'Asia/Karachi');

  // other server-wide changes keep it
  await run({ name: 'Default', language: 'fr' });
  assert.deepEqual([(await getTranscriptSettings(db, GUILD)).timezone, (await getTranscriptSettings(db, GUILD)).language], ['Asia/Karachi', 'fr']);

  assert.match((await run({ name: 'Default', timezone: 'Mars/Olympus' })).data.content, /don't recognise the time zone `Mars\/Olympus`.*Nothing was saved/);
  assert.match((await run({ name: 'Default', timezone: 'UTC', clear: 'timezone' })).data.content, /either `timezone` or `clear:timezone`/);
  assert.match((await run({ name: 'Team A', timezone: 'Asia/Karachi' })).data.content, /apply to the whole server, so they are set on the Default setup/);
  assert.equal((await getTranscriptSettings(db, GUILD)).timezone, 'Asia/Karachi', 'none of those changed it');

  await run({ name: 'Default', clear: 'timezone' });
  assert.equal((await getTranscriptSettings(db, GUILD)).timezone, null);
  assert.equal(db.sql('SELECT COUNT(*) AS n FROM named_recording_setups')[0].n, 0, 'clearing it is not a channel change and saves no setup');

  assert.match((await run({ name: 'Default', timezone: 'Asia/Karachi' }, '0')).data.content, /Manage Server/);
});

test('a saved transcript keeps its session\'s zone, and the web page shows its date (and the link\'s end date) in it', async () => {
  const t = setup();
  await setUserTimezone(t.db, STARTER, 'Asia/Karachi', NOW);
  t.session('sesspage0001');
  const body = {
    id: 'tzpag2', session_id: 'sesspage0001', guild_id: GUILD, voice_channel_id: VC, post_channel_id: VC, transcript_message_id: null,
    summary_message_id: null, started_at: LATE, duration_sec: 600, speakers: [{ name: 'Alice', speaking_sec: 300 }], engine: 'parakeet',
    language: 'en', transcript_text: 'MEETING TRANSCRIPT\n\n[00:00:05] Alice: hello', summary_text: 'Planning\n\n- Alice said hello', actions_text: null,
  };
  const res = await t.send('/api/transcripts', { method: 'POST', body: JSON.stringify(body) });
  assert.equal(res.status, 200);
  const { share_url } = await res.json();
  assert.equal(t.db.sql("SELECT timezone FROM transcripts WHERE id = 'tzpag2'")[0].timezone, 'Asia/Karachi');
  const html = await (await t.send(new URL(share_url).pathname)).text();
  assert.match(html, /<\/svg>Nov 20<\/span>/, 'Friday in Karachi, not Thursday');

  // no session: UTC, as before
  const plain = await t.send('/api/transcripts', { method: 'POST', body: JSON.stringify({ ...body, id: 'tzpag3', session_id: null }) });
  assert.equal(plain.status, 200);
  assert.equal(t.db.sql("SELECT timezone FROM transcripts WHERE id = 'tzpag3'")[0].timezone, 'UTC');
  const html2 = await (await t.send(new URL((await plain.json()).share_url).pathname)).text();
  assert.match(html2, /<\/svg>Nov 19<\/span>/);
});
