// /recording (admin settings) without a voice channel allowlist: the bot records any voice channel Discord lets it join, and the
// glossary and language are whole-server settings on /recording setup name:Default. Also the config endpoint the recorder calls,
// the recorder's side of it, and the Discord channel lookup.
import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { handleInteraction } from '../src/commands.js';
import { COMMANDS } from '../src/definitions.js';
import { createDiscordClient } from '../src/discord.js';
import { getTranscriptSettings } from '../src/recording-store.js';
import { saveNamedSetup } from '../src/named-setups.js';
import { createFakeDiscord, createTestDb } from './helpers/d1.js';
import { parseSessionConfig } from '../recorder/config.mjs';
import { fetchRemoteTeam } from '../recorder/remote-config.mjs';

const NOW = Math.floor(Date.UTC(2026, 10, 19, 12, 0, 0) / 1000);
const SECRET = 'test-shared-secret-value';
const GUILD = '222222222222222222';
const OTHER_GUILD = '888888888888888888';
const VC = '111111111111111111';
const VC2 = '555555555555555555';
const TXT = '333333333333333333';
const BAK = '444444444444444444';
const ADMIN = '700000000000000001';
const MEMBER = '700000000000000002';
const MANAGE = String(0x20);

const goodChannels = () => ({
  [VC]: { type: 2, guildId: GUILD, name: 'Design Sync' },
  [VC2]: { type: 2, guildId: GUILD, name: 'Eng Standup' },
  [TXT]: { type: 0, guildId: GUILD, name: 'transcripts' },
  [BAK]: { type: 5, guildId: GUILD, name: 'backups' },
});

function setup({ channels = goodChannels(), script = [], withDefer = false, recorder = { async dispatch() { return { ok: true }; } } } = {}) {
  const db = createTestDb();
  const discord = createFakeDiscord(script, { channels, voice: { [ADMIN]: VC } });
  const deferred = [];
  const run = (interaction) =>
    handleInteraction(interaction, { db, discord, recorder, nowSec: NOW, defer: withDefer ? (p) => deferred.push(p) : null });
  return { db, discord, run, deferred };
}

const optionsOf = (opts) => Object.entries(opts).map(([n, v]) => ({ name: n, value: v, type: typeof v === 'boolean' ? 5 : 3 }));
const slash = (name, opts = {}, { user = ADMIN, perms = MANAGE, guild = GUILD } = {}) => ({
  type: 2,
  guild_id: guild,
  channel_id: '999999999999999999',
  application_id: 'app1',
  token: 'tok',
  member: { user: { id: user }, permissions: perms },
  data: { name, options: optionsOf(opts) },
});
/** /recording <sub> with options. */
const rec = (sub, opts = {}, who = {}) => {
  const i = slash('recording', {}, who);
  i.data.options = [{ name: sub, type: 1, options: optionsOf(opts) }];
  return i;
};
const isPrivate = (r) => (r.data.flags & 64) === 64;
const named = (db) => db.sql('SELECT COUNT(*) AS n FROM named_recording_setups')[0].n;

// ---------- who may use /recording ----------

test('/recording: only people with Manage Server (or Administrator) can use any of its subcommands', async () => {
  const t = setup();
  for (const [sub, opts] of [['setup', { name: 'Default', post: false }], ['setup', { name: 'Default', glossary: 'X' }], ['list', {}], ['delete', { name: 'Sales' }]]) {
    const denied = await t.run(rec(sub, opts, { user: MEMBER, perms: '0' }));
    assert.ok(isPrivate(denied));
    assert.match(denied.data.content, /Manage Server/, sub);
    const other = await t.run(rec(sub, opts, { user: MEMBER, perms: String(0x400) })); // View Channel only
    assert.match(other.data.content, /Manage Server/, sub);
  }
  assert.equal(t.db.sql('SELECT COUNT(*) AS n FROM transcript_settings')[0].n, 0);
  assert.equal(t.discord.posts.length, 0);
  assert.doesNotMatch((await t.run(rec('list', {}, { perms: String(0x8) }))).data.content, /Manage Server/); // Administrator
});

test('/recording voice-channel is gone: an old command name gets the list of what exists', async () => {
  const t = setup();
  const r = await t.run(rec('voice-channel', { voice_channel: VC }));
  assert.match(r.data.content, /Use `\/recording setup`, `\/recording list` or `\/recording delete`\./);
  assert.equal(t.db.sql('SELECT COUNT(*) AS n FROM recording_setups')[0].n, 0, 'nothing is written to the old table');
});

// ---------- glossary and language: whole server, on the Default setup ----------

test('glossary and language are saved for the whole server on the Default setup, without creating a saved Default', async () => {
  const t = setup();
  const r = await t.run(rec('setup', { name: 'Default', glossary: 'LiteCut, CapCut=Cap Cut|Cap cut', language: 'ES' }));
  assert.ok(isPrivate(r));
  assert.match(r.data.content, /^Saved\./);
  assert.match(r.data.content, /• Language \(whole server\): \*\*es\*\*\./);
  assert.match(r.data.content, /• Glossary \(whole server\): LiteCut, CapCut=Cap Cut\|Cap cut\./);
  const s = await getTranscriptSettings(t.db, GUILD);
  assert.deepEqual([s.save, s.post, s.glossary, s.language], [true, true, 'LiteCut, CapCut=Cap Cut|Cap cut', 'es']);
  assert.equal(named(t.db), 0, 'changing only server settings does not save a Default setup');
  assert.equal(t.discord.posts.length, 0, 'no channel is involved, so nothing is posted');
  // another server is untouched
  assert.equal((await getTranscriptSettings(t.db, OTHER_GUILD)).glossary, '');
});

test('save/post and glossary/language are kept when the other ones change', async () => {
  const t = setup();
  await t.run(rec('setup', { name: 'Default', glossary: 'LiteCut', language: 'fr' }));
  await t.run(rec('setup', { name: 'Default', post: false }));
  let s = await getTranscriptSettings(t.db, GUILD);
  assert.deepEqual([s.post, s.glossary, s.language], [false, 'LiteCut', 'fr'], 'turning post off kept the glossary');
  await t.run(rec('setup', { name: 'Default', glossary: 'CapCut' }));
  s = await getTranscriptSettings(t.db, GUILD);
  assert.deepEqual([s.post, s.glossary, s.language], [false, 'CapCut', 'fr'], 'changing the glossary kept post and language');
  // a channel on the Default is refused (the Default has no channels), and the language typed with it is not saved either
  assert.match((await t.run(rec('setup', { name: 'Default', private_channel: TXT, language: 'de' }))).data.content, /The Default setup has no channels/);
  s = await getTranscriptSettings(t.db, GUILD);
  assert.deepEqual([s.post, s.glossary, s.language], [false, 'CapCut', 'fr']);
  assert.equal(named(t.db), 0);
});

test('clear:glossary empties it; glossary with clear:glossary is refused; just the name shows everything', async () => {
  const t = setup();
  await t.run(rec('setup', { name: 'Default', glossary: 'LiteCut' }));
  assert.match((await t.run(rec('setup', { name: 'Default', glossary: 'X', clear: 'glossary' }))).data.content, /Pick either `glossary` or `clear:glossary`, not both/);
  assert.equal((await getTranscriptSettings(t.db, GUILD)).glossary, 'LiteCut');
  await t.run(rec('setup', { name: 'Default', clear: 'glossary' }));
  assert.equal((await getTranscriptSettings(t.db, GUILD)).glossary, '');
  const shown = (await t.run(rec('setup', { name: 'Default' }))).data.content;
  assert.match(shown, /• Language \(whole server\): \*\*en\*\*\./);
  assert.match(shown, /• Glossary \(whole server\): none\./);
  assert.match(shown, /• Post \(named setups, whole server\)/);
  assert.doesNotMatch(shown, /Save \(whole server\)/, 'saving is always on');
});

test('glossary, language and clear:glossary only on the Default: a named setup refuses them and nothing changes', async () => {
  const t = setup();
  await saveNamedSetup(t.db, { guildId: GUILD, name: 'Sales', privateChannelId: TXT, createdBy: ADMIN }, NOW);
  for (const opts of [{ glossary: 'X' }, { language: 'fr' }, { clear: 'glossary' }]) {
    const r = await t.run(rec('setup', { name: 'Sales', ...opts }));
    assert.match(r.data.content, /apply to the whole server, so they are set on the Default setup/, JSON.stringify(opts));
  }
  assert.equal(t.db.sql('SELECT COUNT(*) AS n FROM transcript_settings')[0].n, 0);
});

test('glossary and language are validated; control characters are removed and spaces collapsed', async () => {
  const t = setup();
  for (const [opts, why] of [
    [{ language: 'english' }, /2 or 3 letter code/],
    [{ language: 'e1' }, /2 or 3 letter code/],
    [{ glossary: 'x'.repeat(501) }, /too long \(max 500/],
  ]) {
    assert.match((await t.run(rec('setup', { name: 'Default', ...opts }))).data.content, why, JSON.stringify(opts).slice(0, 40));
  }
  assert.equal(t.db.sql('SELECT COUNT(*) AS n FROM transcript_settings')[0].n, 0, 'nothing saved on a mistake');
  await t.run(rec('setup', { name: 'Default', glossary: ' Lite\u0000Cut ,\n\t CapCut  ' }));
  assert.equal((await getTranscriptSettings(t.db, GUILD)).glossary, 'Lite Cut , CapCut');
});

// ---------- /recording list ----------

test('list: the setups and the whole-server line (post, language, glossary), and how voice channels are chosen', async () => {
  const t = setup();
  const empty = (await t.run(rec('list'))).data.content;
  assert.match(empty, /\*\*Recording setups\*\*/);
  assert.match(empty, /\*\*Default\*\*\n• Nothing is posted in a channel/);
  assert.match(empty, /\*\*Whole server\*\*.*: post \*\*on\*\*, language \*\*en\*\*, glossary: none\./);
  assert.doesNotMatch(empty, /save \*\*/, 'saving is always on, so it is not listed');
  assert.match(empty, /Any voice channel the bot may join can be recorded: choose which ones in Discord \(the bot's \*\*View Channel\*\* and \*\*Connect\*\* permissions\)\./);
  assert.doesNotMatch(empty, /Voice channels that may be recorded|voice-channel/);

  await saveNamedSetup(t.db, { guildId: GUILD, name: 'Sales', privateChannelId: TXT, createdBy: ADMIN }, NOW);
  await t.run(rec('setup', { name: 'Default', post: false, glossary: 'g'.repeat(300), language: 'fr' }));
  const text = (await t.run(rec('list'))).data.content;
  assert.ok(text.indexOf('**Recording setups**') < text.indexOf('**Sales**'));
  assert.ok(text.indexOf('**Sales**') < text.indexOf('**Whole server**'));
  assert.match(text, /post \*\*off\*\*, language \*\*fr\*\*, glossary: g+\.\.\./, 'a long glossary is shortened');
  assert.doesNotMatch((await t.run(rec('list', {}, { guild: OTHER_GUILD }))).data.content, /Sales|language \*\*fr/); // another server sees nothing
});

test('list: the reply always fits Discord\'s 2000-character limit, even with 25 long setups and a 500-character glossary', async () => {
  const t = setup();
  for (let i = 0; i < 25; i++) {
    await saveNamedSetup(t.db, { guildId: GUILD, name: `${'S'.repeat(45)} ${String(i).padStart(2, '0')}`, privateChannelId: TXT, summaryChannelId: BAK, linkChannelId: VC2, audio: true, createdBy: ADMIN }, NOW);
  }
  await t.run(rec('setup', { name: 'Default', glossary: 'g'.repeat(500) }));
  const text = (await t.run(rec('list'))).data.content;
  assert.ok(text.length <= 2000, `reply was ${text.length} characters`);
  assert.match(text, /…and \d+ more\. Use `\/recording setup name:<name>`/);
  assert.match(text, /\*\*Whole server\*\*/, 'the whole-server line is never cut off');
});

// ---------- /recording delete ----------

test('delete: needs a name, and deletes only that recording setup', async () => {
  const t = setup();
  await saveNamedSetup(t.db, { guildId: GUILD, name: 'Sales', privateChannelId: TXT, createdBy: ADMIN }, NOW);
  for (const opts of [{}, { name: '   ' }]) assert.match((await t.run(rec('delete', opts))).data.content, /Give the `name` of the recording setup to delete/, JSON.stringify(opts));
  assert.equal(named(t.db), 1, 'nothing was deleted');
  assert.match((await t.run(rec('delete', { name: 'Sales' }))).data.content, /Deleted the recording setup \*\*Sales\*\*/);
  assert.equal(named(t.db), 0);
});

// ---------- definitions ----------

test('definitions: /recording is the only admin command, limited to Manage Server by default', () => {
  const by = (n) => COMMANDS.find((c) => c.name === n);
  assert.equal(by('recording').default_member_permissions, '32');
  assert.deepEqual(by('recording').contexts, [0]);
  assert.ok(!by('recording').options.some((o) => o.name === 'voice-channel'), 'no voice channel allowlist');
  assert.ok(!COMMANDS.some((c) => c.name !== 'recording' && c.default_member_permissions), 'other commands stay open to everyone');
  assert.deepEqual(by('start-recording').options.find((o) => o.name === 'channel').channel_types, [2]);
});

// ---------- the Worker endpoint the recorder calls ----------

function api(db) {
  const env = { DB: db, WORKER_SHARED_SECRET: SECRET };
  return (method, path, secret = SECRET) =>
    worker.fetch(new Request(`https://w.example${path}`, { method, headers: secret === null ? {} : { Authorization: `Bearer ${secret}` } }), env, { waitUntil() {} });
}
// The session was started from TXT, so with no recording setup channels that is where its transcript goes.
const addSession = (db, id, channel = VC, guild = GUILD, status = 'starting') =>
  db.sql(`INSERT INTO recording_sessions (id, voice_channel_id, guild_id, started_by, status, created_at, updated_at, start_channel_id) VALUES ('${id}', '${channel}', '${guild}', 'u', '${status}', ${NOW}, ${NOW}, '${TXT}')`);

test('config endpoint: needs the secret; any session\'s voice channel gets its settings, with the server\'s glossary and language', async () => {
  const t = setup();
  await t.run(rec('setup', { name: 'Default', glossary: 'Foo', language: 'fr' }));
  addSession(t.db, 'sess1234');
  addSession(t.db, 'never1set', '666666666666666666'); // a voice channel nobody set up: no allowlist, so it is answered all the same
  addSession(t.db, 'endedone', VC2, GUILD, 'done');
  addSession(t.db, 'othersrv', VC2, OTHER_GUILD);
  const call = api(t.db);

  const ok = await call('GET', '/api/sessions/sess1234/config');
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await ok.json(), {
    // no setup name on the session: the Default, which posts nothing in a channel (and 'u' is nobody to message)
    voice_channel_id: VC, guild_id: GUILD, name: null, transcript_channel_id: null, save: true, post: false, dm_user_id: null, backup_channel_id: null, glossary: 'Foo', language: 'fr', timezone: 'UTC',
    summary_channel_id: null, link_channel_id: null, audio_channel_id: null, setup_name: null,
  });
  const unset = await (await call('GET', '/api/sessions/never1set/config')).json();
  assert.equal(unset.voice_channel_id, '666666666666666666');
  const other = await (await call('GET', '/api/sessions/othersrv/config')).json();
  assert.deepEqual([other.guild_id, other.glossary, other.language], [OTHER_GUILD, '', 'en'], 'another server has its own (default) settings');
  for (const secret of [null, 'wrong', '']) assert.equal((await call('GET', '/api/sessions/sess1234/config', secret)).status, 401);
  assert.equal((await call('POST', '/api/sessions/sess1234/config')).status, 405);
  assert.equal((await call('GET', '/api/sessions/unknownid/config')).status, 404);
  assert.equal((await call('GET', '/api/sessions/bad%20id/config')).status, 404);
  assert.equal((await call('GET', '/api/sessions/endedone/config')).status, 409, 'an ended session is refused');
  const text = await (await call('GET', '/api/sessions/sess1234/config')).text();
  assert.ok(!text.includes(VC2), 'never another session\'s channel');
});

// ---------- the recorder side ----------

const goodTeam = { voiceChannelId: VC, name: 'Design', transcriptChannelId: TXT, save: true, post: true, dmUserId: '', backupChannelId: '', glossary: 'Foo', language: 'en', timezone: '', summaryChannelId: '', linkChannelId: '', audioChannelId: '', setupName: '' };
const ENV = { DISCORD_TOKEN: 't', CHANNEL_ID: VC };

test('parseSessionConfig: settings from the Worker win; TEAM_CONFIG is only the fallback', () => {
  const fromWorker = parseSessionConfig({ ...ENV, TEAM_CONFIG: 'not even json' }, goodTeam);
  assert.deepEqual(fromWorker.team, { name: 'Design', nameFromChannel: false, transcriptChannelId: TXT, save: true, post: true, dmUserId: '', backupChannelId: '', glossary: 'Foo', language: 'en', timezone: 'UTC', summaryChannelId: '', linkChannelId: '', audioChannelId: '', setupName: '' });
  const teamConfig = JSON.stringify({ [VC]: { name: 'FromSecret', transcriptChannelId: BAK } });
  assert.equal(parseSessionConfig({ ...ENV, TEAM_CONFIG: teamConfig }, goodTeam).team.name, 'Design');
  assert.equal(parseSessionConfig({ ...ENV, TEAM_CONFIG: teamConfig }, null).team.name, 'FromSecret');
  assert.equal(parseSessionConfig({ ...ENV, TEAM_CONFIG: teamConfig }).team.name, 'FromSecret'); // old call style still works
});

test('parseSessionConfig: no name from the Worker means the voice channel\'s name will be used (until then "Team")', () => {
  const cfg = parseSessionConfig(ENV, { ...goodTeam, name: '' });
  assert.deepEqual([cfg.team.name, cfg.team.nameFromChannel], ['Team', true]);
});

test('parseSessionConfig: Worker settings are checked too, and the error says how to start a recording properly', () => {
  assert.throws(() => parseSessionConfig(ENV, { ...goodTeam, voiceChannelId: VC2 }), /different voice channel/);
  assert.throws(() => parseSessionConfig(ENV, { ...goodTeam, transcriptChannelId: 'nope' }), /transcriptChannelId/);
  assert.throws(() => parseSessionConfig(ENV, { ...goodTeam, backupChannelId: TXT }), /different channel/);
  assert.throws(() => parseSessionConfig(ENV, null), /not started by the Worker with \/start-recording or a scheduled meeting, and TEAM_CONFIG has no entry/);
});

test('fetchRemoteTeam: found, not started by the Worker, 404, bad secret', async () => {
  let seen;
  const fetchImpl = async (url, init) => {
    seen = { url, auth: init.headers.Authorization };
    return new Response(JSON.stringify({ voice_channel_id: VC, name: 'Design', transcript_channel_id: TXT, backup_channel_id: null, glossary: 'Foo', language: 'en' }), { status: 200 });
  };
  const env = { SESSION_ID: 'sess1234', WORKER_URL: 'https://w.example/', WORKER_SHARED_SECRET: SECRET };
  assert.deepEqual(await fetchRemoteTeam(env, { fetchImpl }), { found: true, team: goodTeam });
  assert.equal(seen.url, 'https://w.example/api/sessions/sess1234/config');
  assert.equal(seen.auth, `Bearer ${SECRET}`);

  const never = async () => { throw new Error('must not be called'); };
  for (const bad of [{}, { ...env, SESSION_ID: '' }, { ...env, WORKER_URL: 'http://insecure.example' }, { ...env, WORKER_SHARED_SECRET: '' }, { ...env, SESSION_ID: 'bad id!' }]) {
    const r = await fetchRemoteTeam(bad, { fetchImpl: never });
    assert.equal(r.found, false);
    assert.match(r.reason, /not started by the Worker/);
  }
  assert.match((await fetchRemoteTeam(env, { fetchImpl: async () => new Response('{}', { status: 404 }) })).reason, /does not know this recording session/);
  assert.match((await fetchRemoteTeam(env, { fetchImpl: async () => new Response('{}', { status: 401 }) })).reason, /rejected WORKER_SHARED_SECRET/);
});

test('fetchRemoteTeam: retries a flaky Worker, gives up politely, never throws, and a 404 is not retried', async () => {
  const env = { SESSION_ID: 'sess1234', WORKER_URL: 'https://w.example', WORKER_SHARED_SECRET: SECRET };
  const sleeps = [];
  const sleep = async (ms) => { sleeps.push(ms); };
  let n = 0;
  const flaky = async () => {
    n++;
    if (n === 1) throw new Error('network down');
    if (n === 2) return new Response('', { status: 503 });
    return new Response(JSON.stringify({ voice_channel_id: VC, name: 'D', transcript_channel_id: TXT }), { status: 200 });
  };
  assert.equal((await fetchRemoteTeam(env, { fetchImpl: flaky, sleep })).found, true);
  assert.equal(n, 3);
  assert.deepEqual(sleeps, [1500, 3000]);

  const down = await fetchRemoteTeam(env, { fetchImpl: async () => { throw new Error('x'); }, sleep });
  assert.deepEqual(down, { found: false, reason: 'the Worker could not be reached' });
  assert.match((await fetchRemoteTeam(env, { fetchImpl: async () => new Response('', { status: 500 }), sleep })).reason, /HTTP 500/);
  assert.equal((await fetchRemoteTeam(env, { fetchImpl: async () => new Response('not json', { status: 200 }), sleep })).found, false);
  let calls = 0;
  await fetchRemoteTeam(env, { fetchImpl: async () => { calls++; return new Response('', { status: 404 }); }, sleep });
  assert.equal(calls, 1);
});

test('contract: the recorder\'s fetchRemoteTeam and the Worker agree, end to end from /recording setup and /start-recording', async () => {
  const t = setup();
  await t.run(rec('setup', { name: 'Default', glossary: 'LiteCut', language: 'es' }));
  await t.run(slash('start-recording', {})); // ADMIN is "in" VC, a channel nobody set up
  const [s] = t.db.sql('SELECT * FROM recording_sessions');
  assert.equal(s.voice_channel_id, VC);
  const call = api(t.db);
  const fetchImpl = (url, init) => call('GET', new URL(url).pathname, init.headers.Authorization.replace('Bearer ', ''));
  const env = { DISCORD_TOKEN: 't', CHANNEL_ID: VC, SESSION_ID: s.id, WORKER_URL: 'https://w.example', WORKER_SHARED_SECRET: SECRET };
  const remote = await fetchRemoteTeam(env, { fetchImpl });
  assert.equal(remote.found, true);
  const cfg = parseSessionConfig(env, remote.team); // no TEAM_CONFIG at all
  assert.deepEqual(
    [cfg.team.name, cfg.team.nameFromChannel, cfg.team.glossary, cfg.team.language, cfg.team.backupChannelId, cfg.team.setupName],
    ['Team', true, 'LiteCut', 'es', '', 'Default'],
    'the heading will be the voice channel\'s name; the glossary and language are the server\'s',
  );
  assert.equal(cfg.sessionId, s.id);
});

// ---------- Discord client ----------

test('getChannel: parses a channel, reports 403/404 and network errors, sends the bot header', async () => {
  const make = (res) => createDiscordClient({ token: 'tkn', apiBase: 'https://d.example/api', fetchImpl: async (url, init) => { make.seen = { url, init }; return res(); } });
  const ok = make(() => new Response(JSON.stringify({ id: VC, type: 2, guild_id: GUILD, name: 'Design Sync' }), { status: 200 }));
  assert.deepEqual(await ok.getChannel(VC), { ok: true, channel: { id: VC, type: 2, guildId: GUILD, name: 'Design Sync', hiddenFromEveryone: false } });
  assert.equal(make.seen.url, `https://d.example/api/channels/${VC}`);
  assert.equal(make.seen.init.headers.Authorization, 'Bot tkn');
  assert.deepEqual(await make(() => new Response('', { status: 404 })).getChannel(VC), { ok: false, status: 404, error: 'HTTP 404' });
  assert.equal((await make(() => new Response('', { status: 403 })).getChannel(VC)).status, 403);
  assert.equal((await make(() => { throw new Error('offline'); }).getChannel(VC)).ok, false);
  assert.equal((await make(() => new Response('junk', { status: 200 })).getChannel(VC)).ok, false);
  assert.equal((await make(() => new Response(JSON.stringify({ id: VC, type: 1 }), { status: 200 })).getChannel(VC)).channel.guildId, null); // a DM channel has no server
  // A channel whose own permissions deny View Channel to @everyone (the role with the server's id) counts as hidden from everyone.
  const hidden = make(() => new Response(JSON.stringify({ id: TXT, type: 0, guild_id: GUILD, name: 'p', permission_overwrites: [{ id: GUILD, type: 0, allow: '0', deny: String(1 << 10) }] }), { status: 200 }));
  assert.equal((await hidden.getChannel(TXT)).channel.hiddenFromEveryone, true);
  const allowed = make(() => new Response(JSON.stringify({ id: TXT, type: 0, guild_id: GUILD, name: 'p', permission_overwrites: [{ id: GUILD, type: 0, allow: String(1 << 10), deny: '0' }, { id: ADMIN, type: 1, allow: '0', deny: String(1 << 10) }] }), { status: 200 }));
  assert.equal((await allowed.getChannel(TXT)).channel.hiddenFromEveryone, false, 'a member overwrite is not @everyone');
});
