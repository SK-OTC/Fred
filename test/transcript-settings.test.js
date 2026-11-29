// The server-wide save/post switches (now on /recording setup name:Default), where a recording's results go once the old
// /transcript-settings destination and the per-voice-channel transcript channel are gone, and the migrations that moved them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleInteraction } from '../src/commands.js';
import { handleApi } from '../src/api.js';
import { createFakeDiscord, createTestDb } from './helpers/d1.js';
import { DEFAULT_TRANSCRIPT_SETTINGS, getTranscriptSettings, resolveRouting, resolveTranscriptTarget, saveTranscriptSettings } from '../src/recording-store.js';
import { saveNamedSetup } from '../src/named-setups.js';
import { describeSettings } from '../src/named-setup-commands.js';

const NOW = Math.floor(Date.UTC(2026, 10, 19, 12, 0, 0) / 1000);
const GUILD = '222222222222222222';
const VC = '111111111111111111';
const START = '999999999999999999'; // where /start-recording is typed
const DEST = '444444444444444444'; // a private text channel (the Default setup's private channel)
const OLD_TXT = '333333333333333333'; // an old per-voice-channel transcript channel, no longer used
const VOICE_OTHER = '555555555555555555';
const ADMIN = '700000000000000001';
const MEMBER = '700000000000000002';
const SECRET = 'a-long-shared-secret-for-tests';
const MANAGE = '32';

const channels = { [DEST]: { type: 0, guildId: GUILD, name: 'meeting-notes', private: true }, [VOICE_OTHER]: { type: 2, guildId: GUILD, name: 'Voice' }, [VC]: { type: 2, guildId: GUILD, name: 'Design' } };

function setup({ oldTranscript = null, recorder = { calls: [], async dispatch(i) { this.calls.push(i); return { ok: true }; } } } = {}) {
  const db = createTestDb();
  db.sql(
    `INSERT INTO recording_setups (voice_channel_id, guild_id, name, transcript_channel_id, created_by, created_at, updated_at) VALUES ('${VC}', '${GUILD}', 'Design', ${oldTranscript ? `'${oldTranscript}'` : 'NULL'}, 'admin', ${NOW}, ${NOW})`,
  );
  const discord = createFakeDiscord([], { channels, voice: { [ADMIN]: VC } });
  const run = (interaction) => handleInteraction(interaction, { db, discord, recorder, nowSec: NOW });
  return { db, discord, recorder, run };
}

const optionsOf = (opts) => Object.entries(opts).map(([n, v]) => ({ name: n, value: v, type: typeof v === 'boolean' ? 5 : 3 }));
const slash = (name, opts = {}, { user = ADMIN, perms = MANAGE } = {}) => ({
  type: 2,
  guild_id: GUILD,
  channel_id: START,
  application_id: 'app1',
  token: 'tok',
  member: { user: { id: user }, permissions: perms },
  data: { name, options: optionsOf(opts) },
});
const setupCmd = (opts = {}, who = {}) => {
  const i = slash('recording', {}, who);
  i.data.options = [{ name: 'setup', type: 1, options: optionsOf(opts) }];
  return i;
};
const defaults = (opts = {}, who) => setupCmd({ name: 'Default', ...opts }, who);
const settingsRows = (db) => db.sql('SELECT COUNT(*) AS n FROM transcript_settings')[0].n;
const namedRows = (db) => db.sql('SELECT * FROM named_recording_setups ORDER BY name_key');
const setDefaultPrivate = (db, id) => saveNamedSetup(db, { guildId: GUILD, name: 'Default', privateChannelId: id, createdBy: ADMIN }, NOW);

const config = async (db, id) =>
  (await handleApi(new Request(`https://w.example/api/sessions/${id}/config`, { headers: { Authorization: `Bearer ${SECRET}` } }), { DB: db, WORKER_SHARED_SECRET: SECRET }, new URL(`https://w.example/api/sessions/${id}/config`), NOW)).json();

// ---------- resolving where results go ----------

test('resolveTranscriptTarget: save and post in the channel where recording was started; nowhere when there is none', () => {
  assert.deepEqual(resolveTranscriptTarget({ settings: DEFAULT_TRANSCRIPT_SETTINGS, session: { start_channel_id: START } }), { save: true, post: true, channelId: START });
  assert.equal(resolveTranscriptTarget({ settings: DEFAULT_TRANSCRIPT_SETTINGS, session: {} }).channelId, null, 'nowhere to post');
  assert.equal(resolveTranscriptTarget({ settings: DEFAULT_TRANSCRIPT_SETTINGS, session: null }).channelId, null);
});

test('routing ignores a leftover destination and an old per-voice-channel transcript channel', () => {
  const settings = { save: true, post: true, destination: DEST }; // a stale field, as an older caller might still pass
  const setup = { transcript_channel_id: OLD_TXT, backup_channel_id: null };
  assert.equal(resolveTranscriptTarget({ settings, setup, session: { start_channel_id: START } }).channelId, START);
  assert.equal(resolveRouting({ settings, setup, session: { setup_name: 'Sales', start_channel_id: START } }).privateChannelId, START);
  // the named recording setup's private channel (fixed on the session when it started) is what wins
  assert.equal(resolveRouting({ settings, setup, session: { setup_name: 'Sales', start_channel_id: START, private_channel_id: DEST } }).privateChannelId, DEST);
});

test('resolveRouting: the Default setup never posts in a channel, even with a private channel saved before 2026-11-29', () => {
  const on = { save: true, post: true };
  for (const setup_name of ['Default', 'default', null, undefined, '']) {
    const r = resolveRouting({ settings: on, session: { setup_name, start_channel_id: START, private_channel_id: DEST, summary_channel_id: DEST } });
    assert.deepEqual([r.dmOnly, r.post, r.privateChannelId, r.summaryChannelId, r.linkChannelId, r.save], [true, false, null, null, null, true], String(setup_name));
  }
  assert.equal(resolveRouting({ settings: on, session: { setup_name: 'Sales', start_channel_id: START } }).dmOnly, false, 'a named setup posts');
});

test('resolveTranscriptTarget: with posting off nothing is posted, whatever channels are known; save is carried through', () => {
  const r = resolveTranscriptTarget({ settings: { save: true, post: false }, session: { start_channel_id: START } });
  assert.deepEqual(r, { save: true, post: false, channelId: null });
  assert.equal(resolveTranscriptTarget({ settings: { save: false, post: true }, session: { start_channel_id: START } }).save, false);
  assert.equal(resolveRouting({ settings: { save: true, post: false }, setup: null, session: { start_channel_id: START, private_channel_id: DEST } }).privateChannelId, null);
});

// ---------- post on /recording setup name:Default (saving is always on) ----------

test('/recording setup name:Default with no options shows the post switch and changes nothing; there is no save switch', async () => {
  const t = setup();
  const r = await t.run(defaults());
  assert.equal(r.data.flags & 64, 64, 'private');
  assert.doesNotMatch(r.data.content, /Save \(whole server\)/, 'saving is always on, so it is not shown as a setting');
  assert.match(r.data.content, /Post \(named setups, whole server\): \*\*on\*\*/);
  assert.match(r.data.content, /Nothing is posted in a channel: the transcript file, the summary and its link are sent in a private message/);
  assert.equal(settingsRows(t.db), 0);
  assert.equal(namedRows(t.db).length, 0);
});

test('post is for people with Manage Server only', async () => {
  const t = setup();
  const r = await t.run(defaults({ post: false }, { user: MEMBER, perms: '0' }));
  assert.match(r.data.content, /Manage Server/);
  assert.equal(settingsRows(t.db), 0);
});

test('post on a setup other than Default is refused, and nothing is saved', async () => {
  const t = setup();
  await saveNamedSetup(t.db, { guildId: GUILD, name: 'Sales', createdBy: ADMIN }, NOW);
  for (const opts of [{ post: false }, { post: true, private_channel: DEST }]) {
    const r = await t.run(setupCmd({ name: 'Sales', ...opts }));
    assert.match(r.data.content, /apply to the whole server, so they are set on the Default setup/, JSON.stringify(opts));
  }
  assert.match((await t.run(setupCmd({ name: 'Brand new', post: false }))).data.content, /whole server/);
  assert.equal(settingsRows(t.db), 0);
  assert.deepEqual(namedRows(t.db).map((s) => [s.name, s.private_channel_id]), [['Sales', null]], 'no setup was created or changed');
  assert.equal(t.discord.posts.length, 0);
});

test('saving is always on: there is no save option, and a save:false left over in the database is read as on', async () => {
  const t = setup();
  // an old command with save:false (Discord no longer offers it) changes nothing about saving
  await t.run(defaults({ save: false, post: false }));
  assert.equal((await getTranscriptSettings(t.db, GUILD)).save, true);
  // a row written before migration 0020 with save = 0
  t.db.sql(`UPDATE transcript_settings SET save = 0 WHERE guild_id = '${GUILD}'`);
  assert.equal((await getTranscriptSettings(t.db, GUILD)).save, true, 'the column is no longer read');
  await saveTranscriptSettings(t.db, GUILD, { save: false, post: true }, ADMIN, NOW);
  assert.equal(t.db.sql(`SELECT save FROM transcript_settings WHERE guild_id = '${GUILD}'`)[0].save, 1, 'and it is always written as 1');
});

test('post off with save on is allowed, says who gets the link, and does not create a saved Default setup', async () => {
  const t = setup();
  const r = await t.run(defaults({ post: false }));
  assert.match(r.data.content, /Saved\./);
  assert.match(r.data.content, /private message to the person who started the recording/);
  assert.match(r.data.content, /for a scheduled meeting: the meeting's creator/);
  assert.deepEqual(await getTranscriptSettings(t.db, GUILD), { save: true, post: false, glossary: '', language: 'en', timezone: null, custom: true });
  assert.equal(namedRows(t.db).length, 0, 'the Default stays built in');
  assert.match((await t.run(defaults())).data.content, /Post \(named setups, whole server\): \*\*off\*\*/);
  // the switch is written with no destination
  assert.equal(t.db.sql('SELECT destination_channel_id FROM transcript_settings')[0].destination_channel_id, null);
});

test('a channel on the Default is refused (it has no channels), with or without other options; nothing is saved or posted', async () => {
  for (const opts of [{ private_channel: DEST }, { summary_channel: DEST }, { private_channel: DEST, post: false }, { clear: 'private_channel' }, { clear: 'all' }]) {
    const t = setup();
    const r = await t.run(defaults(opts));
    assert.match(r.data.content, /The Default setup has no channels/, JSON.stringify(opts));
    assert.match(r.data.content, /make a named setup/);
    assert.match(r.data.content, /Nothing was saved/);
    assert.equal(settingsRows(t.db), 0, 'not even the post switch');
    assert.equal(namedRows(t.db).length, 0);
    assert.equal(t.discord.posts.length, 0);
  }
});

test('a named setup shows a note when posting is off for the whole server', async () => {
  const t = setup();
  await saveNamedSetup(t.db, { guildId: GUILD, name: 'Sales', createdBy: ADMIN }, NOW);
  await saveTranscriptSettings(t.db, GUILD, { save: true, post: false }, ADMIN, NOW);
  assert.match((await t.run(setupCmd({ name: 'Sales' }))).data.content, /posting is off for the whole server/);
});

test('describeSettings: post off says who gets the link; post on adds no note; saving is never offered as a setting', () => {
  assert.match(describeSettings({ save: true, post: false }), /private message to the person who started the recording/);
  assert.match(describeSettings({ save: true, post: false }), /meeting's creator/);
  assert.doesNotMatch(describeSettings({ save: true, post: true }), /private message|posted in full/);
  assert.doesNotMatch(describeSettings({ save: true, post: true }), /Save \(whole server\)/);
});

// ---------- the settings reach the recorder ----------

test('/start-recording remembers the channel it was typed in, and says the results are sent privately', async () => {
  const DM_ONLY = /Nothing is posted in a channel: the transcript file, the summary and its link are sent to you in a private message \(you can share them wherever you like\) a few minutes after it leaves/;
  const t = setup();
  const r = await t.run(slash('start-recording', {}, { perms: '0' }));
  assert.match(r.data.content, DM_ONLY);
  const [s] = t.db.sql('SELECT * FROM recording_sessions');
  assert.equal(s.start_channel_id, START);
  assert.equal(s.started_by, ADMIN);
  assert.equal(s.setup_name, 'Default');

  const withDefault = setup();
  await setDefaultPrivate(withDefault.db, DEST); // a private channel saved on the Default before it became private-only
  assert.match((await withDefault.run(slash('start-recording'))).data.content, DM_ONLY);

  const noPost = setup();
  await saveTranscriptSettings(noPost.db, GUILD, { save: true, post: false }, ADMIN, NOW);
  assert.match((await noPost.run(slash('start-recording'))).data.content, DM_ONLY);
});

test('config endpoint: /start-recording (the Default) -> nothing posted, the starter is messaged; save is always on', async () => {
  const t = setup();
  await t.run(slash('start-recording'));
  const [s] = t.db.sql('SELECT id FROM recording_sessions');
  assert.deepEqual(await config(t.db, s.id), {
    voice_channel_id: VC, guild_id: GUILD, name: null, transcript_channel_id: null, save: true, post: false, dm_user_id: ADMIN, backup_channel_id: null, glossary: '', language: 'en', timezone: 'UTC',
    summary_channel_id: null, link_channel_id: null, audio_channel_id: null, setup_name: 'Default', // /start-recording uses the Default setup
  });
});

test('config endpoint: a private channel left on the Default and old channels are ignored; save is always on', async () => {
  const dest = setup({ oldTranscript: OLD_TXT });
  await setDefaultPrivate(dest.db, DEST);
  await dest.run(slash('start-recording'));
  const d = await config(dest.db, dest.db.sql('SELECT id FROM recording_sessions')[0].id);
  assert.deepEqual([d.transcript_channel_id, d.post, d.dm_user_id], [null, false, ADMIN]);

  const older = setup({ oldTranscript: OLD_TXT });
  older.db.sql(`INSERT INTO transcript_settings (guild_id, save, post, destination_channel_id, updated_by, updated_at) VALUES ('${GUILD}', 1, 1, '${DEST}', 'a', 1)`);
  await older.run(slash('start-recording'));
  assert.equal((await config(older.db, older.db.sql('SELECT id FROM recording_sessions')[0].id)).transcript_channel_id, null, 'neither old channel is read any more');

  const oldNoSave = setup();
  await saveTranscriptSettings(oldNoSave.db, GUILD, { post: true }, ADMIN, NOW);
  oldNoSave.db.sql('UPDATE transcript_settings SET save = 0'); // written before saving became always on
  await oldNoSave.run(slash('start-recording'));
  const n = await config(oldNoSave.db, oldNoSave.db.sql('SELECT id FROM recording_sessions')[0].id);
  assert.equal(n.save, true, 'the recorder is always told to save');
});

test("config endpoint: a scheduled recording's results go privately to the meeting's creator", async () => {
  const t = setup();
  const CREATOR = '700000000000000003';
  const [m] = t.db.sql(`INSERT INTO meetings (guild_id, name, name_key, channel_id, timezone, start_at, created_by, created_at, updated_at) VALUES ('${GUILD}', 'Standup', 'standup', '${START}', 'UTC', ${NOW + 3600}, '${CREATOR}', ${NOW}, ${NOW}) RETURNING id`);
  t.db.sql(`INSERT INTO recording_sessions (id, voice_channel_id, guild_id, started_by, meeting_id, start_channel_id, setup_name, status, created_at, updated_at) VALUES ('sched5678', '${VC}', '${GUILD}', 'scheduled', ${m.id}, '${START}', 'Default', 'starting', ${NOW}, ${NOW})`);
  const c = await config(t.db, 'sched5678');
  assert.deepEqual([c.dm_user_id, c.post, c.transcript_channel_id], [CREATOR, false, null]);

  // a meeting in another server is never trusted for the recipient
  const [other] = t.db.sql(`INSERT INTO meetings (guild_id, name, name_key, channel_id, timezone, start_at, created_by, created_at, updated_at) VALUES ('888888888888888888', 'X', 'x', '${START}', 'UTC', ${NOW + 3600}, '${CREATOR}', ${NOW}, ${NOW}) RETURNING id`);
  t.db.sql(`INSERT INTO recording_sessions (id, voice_channel_id, guild_id, started_by, meeting_id, status, created_at, updated_at) VALUES ('sched9999', '${VOICE_OTHER}', '${GUILD}', 'scheduled', ${other.id}, 'starting', ${NOW}, ${NOW})`);
  assert.equal((await config(t.db, 'sched9999')).dm_user_id, null);
});

test('config endpoint: a scheduled session has nobody to message', async () => {
  const t = setup();
  t.db.sql(`INSERT INTO recording_sessions (id, voice_channel_id, guild_id, started_by, status, created_at, updated_at) VALUES ('sched1234', '${VC}', '${GUILD}', 'scheduled', 'starting', ${NOW}, ${NOW})`);
  const c = await config(t.db, 'sched1234');
  assert.equal(c.dm_user_id, null);
  assert.equal(c.transcript_channel_id, null, 'no start channel and no private channel: the recorder reports it clearly instead of guessing');
});

// ---------- the migrations ----------

const migrationsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../migrations');
const migrationFiles = readdirSync(migrationsDir).sort();
const migrateBefore = (db, prefix) => {
  for (const f of migrationFiles.filter((x) => x < prefix)) db.exec(readFileSync(path.join(migrationsDir, f), 'utf8'));
};
const migrate = (db, prefix) => db.exec(readFileSync(path.join(migrationsDir, migrationFiles.find((x) => x.startsWith(prefix))), 'utf8'));

test('migration 0012 keeps every existing /setup-recording row and makes the transcript channel optional', () => {
  const db = new DatabaseSync(':memory:');
  migrateBefore(db, '0012');
  db.exec(`INSERT INTO recording_setups VALUES ('${VC}', '${GUILD}', 'Design', '${OLD_TXT}', '${DEST}', 'LiteCut', 'fr', 'admin', 5, 6)`);
  migrate(db, '0012');
  const row = db.prepare('SELECT * FROM recording_setups').get();
  assert.deepEqual({ ...row }, { voice_channel_id: VC, guild_id: GUILD, name: 'Design', transcript_channel_id: OLD_TXT, backup_channel_id: DEST, glossary: 'LiteCut', language: 'fr', created_by: 'admin', created_at: 5, updated_at: 6 });
  db.exec(`INSERT INTO recording_setups (voice_channel_id, guild_id, name, created_by, created_at, updated_at) VALUES ('${VOICE_OTHER}', '${GUILD}', 'No transcript channel', 'a', 1, 1)`);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM recording_setups').get().n, 2);
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'recording_setups_by_guild'").get(), 'the guild index is back');
});

test('migration 0017 moves the destination into the Default setup, keeps live recordings on course, and never widens audio', () => {
  const db = new DatabaseSync(':memory:');
  migrateBefore(db, '0017');
  const G1 = '210000000000000001'; // destination, no Default row
  const G2 = '210000000000000002'; // destination, a Default that already names a private channel
  const G3 = '210000000000000003'; // destination, a Default without a private channel
  const G4 = '210000000000000004'; // no transcript settings at all, an old per-voice-channel transcript channel
  const [D1, D2, D3, P2, S3, T4, OWN] = ['3100000000000000a1', '3100000000000000a2', '3100000000000000a3', '3100000000000000b2', '3100000000000000c3', '3100000000000000d4', '3100000000000000e1'];
  const ts = (g, d, save = 1, post = 1) => db.exec(`INSERT INTO transcript_settings (guild_id, save, post, destination_channel_id, updated_by, updated_at) VALUES ('${g}', ${save}, ${post}, '${d}', 'admin-${g.slice(-1)}', 77)`);
  ts(G1, D1, 1, 0);
  ts(G2, D2);
  ts(G3, D3);
  const named = (g, name, { priv = null, summary = null, audio = 0 } = {}) =>
    db.exec(`INSERT INTO named_recording_setups (guild_id, name, name_key, private_channel_id, summary_channel_id, link_channel_id, audio, created_by, created_at, updated_at)
             VALUES ('${g}', '${name}', '${name.toLowerCase()}', ${priv ? `'${priv}'` : 'NULL'}, ${summary ? `'${summary}'` : 'NULL'}, NULL, ${audio}, 'a', 5, 6)`);
  named(G1, 'Sales', { audio: 1 }); // audio on, no private channel of its own, and G1's Default had none: audio must stay unposted
  named(G1, 'Own', { priv: OWN, audio: 1 }); // its own private channel: untouched
  named(G2, 'Default', { priv: P2 });
  named(G2, 'Ops', { audio: 1 }); // already posted audio in the Default's private channel before: untouched
  named(G3, 'Default', { summary: S3 });
  const vc = (id, g, transcript = null) =>
    db.exec(`INSERT INTO recording_setups (voice_channel_id, guild_id, name, transcript_channel_id, created_by, created_at, updated_at) VALUES ('${id}', '${g}', 'Room', ${transcript ? `'${transcript}'` : 'NULL'}, 'a', 1, 1)`);
  vc('400000000000000001', G1, T4);
  vc('400000000000000002', G4, T4);
  vc('400000000000000003', G4);
  vc('400000000000000004', G1);
  const session = (id, voice, g, status, priv = null) =>
    db.exec(`INSERT INTO recording_sessions (id, voice_channel_id, guild_id, started_by, status, created_at, updated_at, private_channel_id) VALUES ('${id}', '${voice}', '${g}', 'u', '${status}', 1, 1, ${priv ? `'${priv}'` : 'NULL'})`);
  session('live1', '400000000000000001', G1, 'running'); // destination beats the old voice channel transcript channel, as before
  session('live4', '400000000000000002', G4, 'starting'); // no destination: the old voice channel transcript channel
  session('live4b', '400000000000000003', G4, 'running'); // nothing to keep: stays null (the start channel)
  session('kept', '400000000000000004', G1, 'running', OWN); // already routed: untouched
  session('ended', '400000000000000001', G1, 'done'); // ended: untouched

  migrate(db, '0017');
  const rows = (sql) => db.prepare(sql).all().map((r) => ({ ...r }));
  const setups = Object.fromEntries(rows('SELECT * FROM named_recording_setups').map((r) => [`${r.guild_id.slice(-1)}:${r.name}`, r]));

  const def1 = setups['1:Default'];
  assert.ok(def1, 'G1 gets a saved Default');
  assert.deepEqual([def1.name_key, def1.private_channel_id, def1.summary_channel_id, def1.link_channel_id, def1.audio, def1.created_by, def1.created_at], ['default', D1, null, null, 0, 'admin-1', 77]);
  assert.equal(setups['2:Default'].private_channel_id, P2, 'a Default that already named a channel keeps it (it already won)');
  assert.deepEqual([setups['3:Default'].private_channel_id, setups['3:Default'].summary_channel_id], [D3, S3]);
  assert.equal(rows(`SELECT * FROM named_recording_setups WHERE guild_id = '${G4}'`).length, 0, 'nothing is made for a server without a destination');

  assert.equal(setups['1:Sales'].audio, 0, 'audio is not switched on into a channel nobody named as private');
  assert.equal(setups['1:Own'].audio, 1);
  assert.equal(setups['2:Ops'].audio, 1);

  const ts2 = rows('SELECT guild_id, save, post, destination_channel_id FROM transcript_settings ORDER BY guild_id');
  assert.deepEqual(ts2.map((r) => [r.save, r.post, r.destination_channel_id]), [[1, 0, null], [1, 1, null], [1, 1, null]], 'save/post kept, destination cleared');

  const s = Object.fromEntries(rows('SELECT id, private_channel_id FROM recording_sessions').map((r) => [r.id, r.private_channel_id]));
  assert.deepEqual(s, { live1: D1, live4: T4, live4b: null, kept: OWN, ended: null });
});

test('migration 0021 clears the Default setup channels, first copying them into named setups that left theirs blank', () => {
  const db = new DatabaseSync(':memory:');
  migrateBefore(db, '0021');
  const [G1, G2, G3] = ['210000000000000001', '210000000000000002', '210000000000000003'];
  const [P1, S1, OWN, OWN_S, P3] = ['3100000000000000a1', '3100000000000000a2', '3100000000000000a3', '3100000000000000a4', '3100000000000000a5'];
  const named = (g, name, priv = null, summary = null) =>
    db.exec(`INSERT INTO named_recording_setups (guild_id, name, name_key, private_channel_id, summary_channel_id, link_channel_id, audio, created_by, created_at, updated_at)
             VALUES ('${g}', '${name}', '${name.toLowerCase()}', ${priv ? `'${priv}'` : 'NULL'}, ${summary ? `'${summary}'` : 'NULL'}, NULL, 0, 'a', 5, 6)`);
  named(G1, 'Default', P1, S1);
  named(G1, 'Blank'); // both blank: gets both of the Default's channels
  named(G1, 'Own', OWN, OWN_S); // its own channels: untouched
  named(G1, 'Half', OWN); // its own private channel, blank summary: only the summary is filled
  named(G2, 'Solo'); // a server with no saved Default: untouched
  named(G3, 'Default', P3); // a Default with only a private channel
  named(G3, 'Team'); // gets the private channel; the summary stays blank (it goes with the transcript, as before)
  migrate(db, '0021');
  const rows = Object.fromEntries(db.prepare('SELECT guild_id, name, private_channel_id, summary_channel_id FROM named_recording_setups').all().map((r) => [`${r.guild_id.slice(-1)}:${r.name}`, [r.private_channel_id, r.summary_channel_id]]));
  assert.deepEqual(rows, {
    '1:Default': [null, null],
    '1:Blank': [P1, S1],
    '1:Own': [OWN, OWN_S],
    '1:Half': [OWN, S1],
    '2:Solo': [null, null],
    '3:Default': [null, null],
    '3:Team': [P3, null],
  });
  migrate(db, '0021'); // running it again changes nothing
  assert.deepEqual(db.prepare("SELECT private_channel_id FROM named_recording_setups WHERE name = 'Blank'").get().private_channel_id, P1);
});
