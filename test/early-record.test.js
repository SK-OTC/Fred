// The early 'record' job (migration 0027): a meeting whose location is a Discord voice channel link starts its recorder
// RECORD_LEAD_SEC (2 minutes) before the start, silently; the start message still reports the recording, and is the second try
// when the early one was refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { handleInteraction } from '../src/commands.js';
import { runDueJobs } from '../src/scheduler.js';
import { RECORD_LEAD_SEC } from '../src/store.js';
import { createSession, endSession } from '../src/recording-store.js';
import { saveNamedSetup } from '../src/named-setups.js';
import { createFakeDiscord, createTestDb } from './helpers/d1.js';

const NOW = Math.floor(Date.UTC(2026, 10, 22, 12, 0, 0) / 1000);
const START = Math.floor(Date.UTC(2026, 10, 23, 15, 0, 0) / 1000);
const EARLY = START - RECORD_LEAD_SEC;
const GUILD = '222222222222222222';
const VC = '111111111111111111';
const OTHER_VC = '555555555555555555';
const MEETING_CH = '999999999999999999';
const ADMIN = '700000000000000001';
const link = (channel = VC) => `https://discord.com/channels/${GUILD}/${channel}`;
const channels = {
  [VC]: { type: 2, guildId: GUILD, name: 'Sales call' },
  [OTHER_VC]: { type: 2, guildId: GUILD, name: 'Lounge' },
  [MEETING_CH]: { type: 0, guildId: GUILD, name: 'general' },
};

function setup() {
  const db = createTestDb();
  const discord = createFakeDiscord([], { channels });
  const calls = [];
  const recorder = { calls, async dispatch(i) { calls.push(i); return { ok: true }; } };
  const run = (interaction) => handleInteraction(interaction, { db, discord, recorder, nowSec: NOW });
  const tick = (nowSec) => runDueJobs({ db, discord, nowSec, recorder });
  return { db, discord, recorder, run, tick };
}
const slash = (name, opts = {}) => ({
  type: 2,
  guild_id: GUILD,
  channel_id: MEETING_CH,
  application_id: 'app1',
  token: 'tok',
  member: { user: { id: ADMIN }, permissions: '32' },
  data: { name, options: Object.entries(opts).map(([n, v]) => ({ name: n, value: v, type: 3 })) },
});
async function scheduled(t, opts = {}) {
  await t.run(slash('new-meeting', { name: 'Pipeline review', date: '2026-11-23', time: '15:00', timezone: 'UTC', reminder: '0', location: link(), ...opts }));
  return t.db.sql('SELECT * FROM meetings ORDER BY id').at(-1);
}
const jobs = (t) => t.db.sql('SELECT kind, fire_at, status FROM jobs ORDER BY fire_at, kind');
const pending = (t) => jobs(t).filter((j) => j.status === 'pending').map((j) => [j.kind, j.fire_at]);
const sessions = (t) => t.db.sql('SELECT * FROM recording_sessions ORDER BY created_at, id');
const startPosts = (t) => t.discord.posts.filter((p) => /is starting now/.test(p.content ?? ''));

test('a voice channel meeting gets a record job 2 minutes before the start; other locations do not', async () => {
  const t = setup();
  await scheduled(t);
  assert.deepEqual(pending(t), [['record', EARLY], ['start', START]]);

  // a Google Meet link, or no location at all, never records, so there is nothing to start early
  await t.run(slash('update-meeting', { name: 'Pipeline review', location: 'https://meet.google.com/abc-defg-hij' }));
  assert.deepEqual(pending(t), [['start', START]]);
  await t.run(slash('update-meeting', { name: 'Pipeline review', location: link() }));
  assert.deepEqual(pending(t), [['record', EARLY], ['start', START]]);

  // moving the meeting moves the record job with it
  await t.run(slash('update-meeting', { name: 'Pipeline review', time: '16:00' }));
  assert.deepEqual(pending(t), [['record', START + 3600 - RECORD_LEAD_SEC], ['start', START + 3600]]);
});

test('the recorder starts 2 minutes early, silently, and the start message reports it with the consent notice', async () => {
  const t = setup();
  const m = await scheduled(t);
  const postsBefore = t.discord.posts.length;

  await t.tick(EARLY - 60);
  assert.equal(t.recorder.calls.length, 0, 'not yet');
  await t.tick(EARLY);
  assert.equal(t.recorder.calls.length, 1, 'recorder started early');
  const [s] = sessions(t);
  assert.deepEqual([s.meeting_id, s.meeting_fire_at, s.voice_channel_id, s.created_at], [m.id, START, VC, EARLY], 'keyed to the occurrence, not the early job');
  assert.equal(t.discord.posts.length, postsBefore, 'nothing posted early');
  assert.equal(jobs(t).find((j) => j.kind === 'record').status, 'sent');

  await t.tick(START);
  assert.equal(t.recorder.calls.length, 1, 'the start job does not record a second time');
  assert.equal(sessions(t).length, 1);
  const [msg] = startPosts(t);
  assert.match(msg.content, new RegExp(`🔴 Recording: the bot joins <#${VC}> two minutes before the start to record and transcribe this meeting \\(recording setup: \\*\\*Default\\*\\*\\)\\. Leave the call if you do not agree\\.`));
});

test('when the early start is refused (another recording still running), the start job tries again and records', async () => {
  const t = setup();
  await scheduled(t);
  const other = await createSession(t.db, { id: 'busyaaaa', channelId: OTHER_VC, guildId: GUILD, startedBy: ADMIN }, EARLY - 600);
  assert.equal(other.ok, true);

  await t.tick(EARLY);
  assert.equal(t.recorder.calls.length, 0);
  const rec = t.db.sql("SELECT status, last_error FROM jobs WHERE kind = 'record'")[0];
  assert.deepEqual([rec.status, rec.last_error], ['skipped', 'a recording is already running in this server'], 'skipped, never failed (so /upcoming-meetings shows no problem)');
  assert.equal(startPosts(t).length, 0);

  await endSession(t.db, 'busyaaaa', 'done', null, START - 30);
  await t.tick(START);
  assert.equal(t.recorder.calls.length, 1, 'recorded at the start instead');
  assert.match(startPosts(t)[0].content, new RegExp(`🔴 Recording: the bot is joining <#${VC}> to record`));
});

test('a late cron run that fires the record and start jobs together records once and reports it as a new recording', async () => {
  const t = setup();
  await scheduled(t);
  await t.tick(START + 30);
  assert.equal(t.recorder.calls.length, 1);
  assert.deepEqual(jobs(t).filter((j) => j.fire_at <= START).map((j) => [j.kind, j.status]), [['record', 'sent'], ['start', 'sent']]);
  const [msg] = startPosts(t);
  assert.match(msg.content, /🔴 Recording: the bot is joining .* Leave the call if you do not agree\./, 'not "already started": the channel had not been told');
});

test('a named setup deleted before the early start: the start message still warns that Default was used', async () => {
  const t = setup();
  await saveNamedSetup(t.db, { guildId: GUILD, name: 'Sales', privateChannelId: null, summaryChannelId: null, linkChannelId: null, audio: false, createdBy: ADMIN }, NOW);
  await scheduled(t, { recording_setup: 'Sales' });
  t.db.sql("DELETE FROM named_recording_setups WHERE name = 'Sales'");
  await t.tick(EARLY);
  await t.tick(START);
  assert.equal(sessions(t)[0].setup_name, 'Default');
  const [msg] = startPosts(t);
  assert.match(msg.content, /two minutes before the start/);
  assert.match(msg.content, /⚠️ The recording setup \*\*Sales\*\* no longer exists, so the \*\*Default\*\* setup is used\./);
});

test('a repeating meeting gets a record job for each occurrence', async () => {
  const t = setup();
  await scheduled(t, { repeat: 'weekly' });
  await t.tick(EARLY);
  await t.tick(START);
  const week = 7 * 86400;
  assert.deepEqual(pending(t), [['record', EARLY + week], ['start', START + week]]);
  await endSession(t.db, sessions(t)[0].id, 'done', null, START + 3600);
  await t.tick(EARLY + week);
  assert.equal(t.recorder.calls.length, 2, 'next week records early too');
  assert.deepEqual(sessions(t).map((s) => [s.meeting_fire_at, s.created_at]), [[START, EARLY], [START + week, EARLY + week]]);
});

test('migration 0027 keeps every job (ids, statuses, counter) and allows the new kind', () => {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../migrations');
  const files = readdirSync(dir).sort();
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');
  for (const f of files.filter((f) => f < '0027')) sqlite.exec(readFileSync(path.join(dir, f), 'utf8'));
  sqlite.exec(`INSERT INTO meetings (guild_id, name, name_key, channel_id, timezone, start_at, reminder_minutes, created_by, created_at, updated_at)
               VALUES ('g', 'M', 'm', 'c', 'UTC', 1000, 15, 'u', 0, 0)`);
  sqlite.exec(`INSERT INTO jobs (id, meeting_id, kind, fire_at, status, attempts, run_after, last_error) VALUES
               (5, 1, 'reminder', 100, 'sent', 1, 100, NULL), (9, 1, 'start', 1000, 'pending', 2, 1060, 'HTTP 500')`);
  sqlite.exec('DELETE FROM jobs WHERE id = 9');
  sqlite.exec(`INSERT INTO jobs (id, meeting_id, kind, fire_at, status, attempts, run_after, last_error) VALUES (7, 1, 'start', 1000, 'pending', 2, 1060, 'HTTP 500')`);
  for (const f of files.filter((f) => f >= '0027')) sqlite.exec(readFileSync(path.join(dir, f), 'utf8'));

  assert.deepEqual(sqlite.prepare('SELECT id, kind, status, attempts, last_error FROM jobs ORDER BY id').all().map((r) => ({ ...r })), [
    { id: 5, kind: 'reminder', status: 'sent', attempts: 1, last_error: null },
    { id: 7, kind: 'start', status: 'pending', attempts: 2, last_error: 'HTTP 500' },
  ]);
  assert.equal(sqlite.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'jobs'").get().seq, 9, 'a deleted id is never reused');
  sqlite.exec("INSERT INTO jobs (meeting_id, kind, fire_at, run_after) VALUES (1, 'record', 880, 880)");
  assert.throws(() => sqlite.exec("INSERT INTO jobs (meeting_id, kind, fire_at, run_after) VALUES (1, 'bogus', 1, 1)"), /CHECK/);
  assert.ok(sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'jobs_due'").get(), 'the due index is back');
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ('jobs_new', '_seq_backup')").get().n, 0);
});
