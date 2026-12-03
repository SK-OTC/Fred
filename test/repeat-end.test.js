// Repeating meetings end (2026-12-03): repeat_for (2 weeks to 1 year, default 1 month) sets meetings.repeat_until; a series made
// before this change keeps no end until someone sets repeat_for.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { DEFAULT_REPEAT_FOR, REPEAT_FOR, lastOccurrence, nextInSeries, rruleWithEnd, seriesEnd, untilStamp } from '../src/repeat.js';
import { addMonthsLocal } from '../src/time.js';
import { handleInteraction } from '../src/commands.js';
import { runDueJobs } from '../src/scheduler.js';
import { runCalendarSync, staleScriptRepeat } from '../src/calendar-sync.js';
import { buildEventResource } from '../src/google-calendar.js';
import { addToCalendarLink } from '../src/calendar-failure.js';
import { insertMeeting, nameKey, replaceJobs } from '../src/store.js';
import { COMMANDS } from '../src/definitions.js';
import { createFakeDiscord, createTestDb } from './helpers/d1.js';

const utc = (y, m, d, h = 0, mi = 0) => Date.UTC(y, m - 1, d, h, mi) / 1000;
const NOW = utc(2026, 12, 3, 12); // Thu 3 Dec 2026, 12:00 UTC
const FRI_9 = utc(2026, 12, 4, 9);
const toOptions = (opts) => Object.entries(opts).map(([name, value]) => ({ name, value, type: 3 }));
const slash = (name, opts = {}, user = 'u1') => ({ type: 2, guild_id: 'g1', channel_id: 'c1', member: { user: { id: user }, permissions: '0' }, data: { name, options: toOptions(opts) } });
const EVENT = 'v0123456789abcdefghijklmn';

function setup() {
  const db = createTestDb();
  const discord = createFakeDiscord();
  const run = (i, nowSec = NOW) => handleInteraction(i, { db, discord, nowSec });
  const row = (name = 'Standup') => db.sql('SELECT * FROM meetings WHERE name = ?', name)[0];
  return { db, discord, run, row };
}
const create = (t, extra = {}) => t.run(slash('new-meeting', { name: 'Standup', date: '2026-12-04', time: '09:00', timezone: 'UTC', repeat: 'daily', ...extra }));

// ---------- the dates ----------

test('seriesEnd: weeks are days, months are calendar months at the same local time; a missing day is the last of the month', () => {
  assert.equal(seriesEnd(FRI_9, '2w', 'UTC'), utc(2026, 12, 18, 9));
  assert.equal(seriesEnd(FRI_9, '1m', 'UTC'), utc(2027, 1, 4, 9));
  assert.equal(seriesEnd(FRI_9, '6m', 'UTC'), utc(2027, 6, 4, 9));
  assert.equal(seriesEnd(FRI_9, '1y', 'UTC'), utc(2027, 12, 4, 9));
  assert.equal(seriesEnd(FRI_9, 'forever', 'UTC'), null, 'an unknown length has no end here (the commands refuse it first)');
  // 31 January + 1 month = 28 February (29 in a leap year)
  assert.equal(addMonthsLocal(utc(2027, 1, 31, 10) * 1000, 'Europe/London', 1) / 1000, utc(2027, 2, 28, 10));
  assert.equal(addMonthsLocal(utc(2028, 1, 31, 10) * 1000, 'Europe/London', 1) / 1000, utc(2028, 2, 29, 10));
  // 09:00 London stays 09:00 across the end of summer time (08:00 UTC in October, 09:00 UTC in November)
  assert.equal(seriesEnd(utc(2026, 10, 15, 8), '1m', 'Europe/London'), utc(2026, 11, 15, 9));
  assert.equal(DEFAULT_REPEAT_FOR, '1m');
});

test('lastOccurrence and nextInSeries: no meeting starts at or after the end; no end = null', () => {
  const end = utc(2027, 1, 4, 9); // Mon 4 Jan 2027, 09:00
  assert.equal(lastOccurrence(FRI_9, 'daily', 'UTC', end), utc(2027, 1, 3, 9));
  assert.equal(lastOccurrence(FRI_9, 'weekly', 'UTC', end), utc(2027, 1, 1, 9));
  assert.equal(lastOccurrence(FRI_9, 'weekdays', 'UTC', end), utc(2027, 1, 1, 9), 'Friday 1 January, not the weekend');
  assert.equal(lastOccurrence(FRI_9, 'weekly', 'UTC', utc(2026, 12, 10, 9)), FRI_9, 'the first meeting is the only one');
  assert.equal(lastOccurrence(FRI_9, 'weekly', 'UTC', null), null);
  assert.equal(nextInSeries(FRI_9, 'daily', 'UTC', utc(2027, 1, 2, 9), end), utc(2027, 1, 3, 9));
  assert.equal(nextInSeries(FRI_9, 'daily', 'UTC', utc(2027, 1, 3, 9), end), null, 'the end itself is not a meeting');
  assert.equal(nextInSeries(FRI_9, 'daily', 'UTC', utc(2027, 1, 3, 9), null), end, 'no end: goes on');
});

test('the Google form of the end is UTC, one second before it; the rule gets ;UNTIL= only when there is an end', () => {
  assert.equal(untilStamp(utc(2027, 1, 4, 9)), '20270104T085959Z');
  assert.equal(untilStamp(null), null);
  assert.equal(rruleWithEnd('daily', FRI_9, 'UTC', utc(2027, 1, 4, 9)), 'RRULE:FREQ=DAILY;UNTIL=20270104T085959Z');
  assert.equal(rruleWithEnd('weekly', FRI_9, 'UTC', null), 'RRULE:FREQ=WEEKLY');
  assert.equal(rruleWithEnd('none', FRI_9, 'UTC', utc(2027, 1, 4, 9)), null);
});

// ---------- the option ----------

test('repeat_for is on /new-meeting, /update-meeting and /add-update-preset, right after repeat, with the lengths repeat.js knows', () => {
  for (const name of ['new-meeting', 'update-meeting', 'add-update-preset']) {
    const options = COMMANDS.find((c) => c.name === name).options;
    const i = options.findIndex((o) => o.name === 'repeat_for');
    assert.equal(options[i - 1].name, 'repeat', name);
    assert.deepEqual(options[i].choices.map((c) => c.value), Object.keys(REPEAT_FOR), name);
    assert.deepEqual(options[i].choices.map((c) => c.name), Object.values(REPEAT_FOR).map((l) => l.label), name);
    assert.ok(options[i].description.length <= 100);
  }
});

// ---------- /new-meeting ----------

test('/new-meeting: a repeat ends after 1 month unless repeat_for says otherwise; the reply names the last meeting', async () => {
  const t = setup();
  const r = await create(t);
  assert.equal(t.row().repeat_until, utc(2027, 1, 4, 9));
  assert.match(r.data.content, new RegExp(`Repeats: daily, last meeting <t:${utc(2027, 1, 3, 9)}:D>`));
  const list = (await t.run(slash('upcoming-meetings'))).data.content;
  assert.match(list, new RegExp(`Standup.*daily, last meeting <t:${utc(2027, 1, 3, 9)}:D>`));

  await create(t, { name: 'Yearly', repeat: 'weekly', repeat_for: '1y' });
  assert.equal(t.row('Yearly').repeat_until, utc(2027, 12, 4, 9));
  await create(t, { name: 'Once', repeat: undefined });
  assert.equal(t.row('Once').repeat_until, null, 'a one-off meeting has no end to keep');
});

test('/new-meeting: repeat_for without a repeat, or a length not in the list, is refused', async () => {
  const t = setup();
  assert.match((await create(t, { repeat: undefined, repeat_for: '3m' })).data.content, /`repeat_for` sets how long a repeating meeting goes on, so pick a `repeat` too/);
  assert.match((await create(t, { repeat: 'none', repeat_for: '3m' })).data.content, /pick a `repeat` too/);
  assert.match((await create(t, { repeat_for: '5y' })).data.content, /Pick `repeat_for` from the list/);
  assert.equal(t.db.sql('SELECT COUNT(*) AS n FROM meetings')[0].n, 0);
});

// ---------- the scheduler ----------

async function seed(db, over) {
  const m = { guild_id: 'g1', name: 'Sync', channel_id: 'c1', location: null, timezone: 'UTC', reminder_minutes: 0, role_id: null, created_by: 'u1', ...over };
  m.name_key = nameKey(m.name);
  m.id = await insertMeeting(db, m, over.start_at - 3600);
  await replaceJobs(db, m, over.start_at - 3600);
  return m;
}

test('scheduler: the last meeting of a series ends it; an earlier one rolls on; a series with no end goes on', async () => {
  const db = createTestDb();
  const discord = createFakeDiscord();
  const at = utc(2027, 1, 3, 9);
  await seed(db, { name: 'Last', start_at: at, repeat: 'daily', repeat_until: utc(2027, 1, 4, 9) });
  await seed(db, { name: 'More', start_at: at, repeat: 'daily', repeat_until: utc(2027, 1, 5, 9) });
  await seed(db, { name: 'Old', start_at: at, repeat: 'daily', repeat_until: null });
  await runDueJobs({ db, discord, nowSec: at + 30 });
  assert.equal(discord.posts.length, 3, 'every start message is posted, the last one too');
  assert.deepEqual(db.sql('SELECT name, status, start_at FROM meetings ORDER BY id').map((r) => [r.name, r.status, r.start_at]), [
    ['Last', 'done', at],
    ['More', 'active', utc(2027, 1, 4, 9)],
    ['Old', 'active', utc(2027, 1, 4, 9)],
  ]);
  assert.deepEqual(db.sql("SELECT m.name FROM jobs j JOIN meetings m ON m.id = j.meeting_id WHERE j.status = 'pending' ORDER BY m.id").map((r) => r.name), ['More', 'Old']);
});

// ---------- /update-meeting ----------

test('/update-meeting: repeat_for counts from the next meeting; moving the whole series moves the end with it', async () => {
  const t = setup();
  await create(t);
  const r = await t.run(slash('update-meeting', { name: 'Standup', repeat_for: '3m' }));
  assert.equal(t.row().repeat_until, utc(2027, 3, 4, 9));
  assert.match(r.data.content, new RegExp(`Repeats: daily, last meeting <t:${utc(2027, 3, 3, 9)}:D>`));

  await t.run(slash('update-meeting', { name: 'Standup', time: '10:00' }));
  assert.deepEqual([t.row().start_at, t.row().repeat_until], [utc(2026, 12, 4, 10), utc(2027, 3, 4, 10)], 'same length, an hour later');
  await t.run(slash('update-meeting', { name: 'Standup', date: '2026-12-10', time: '10:00', repeat_for: '2w' }));
  assert.equal(t.row().repeat_until, utc(2026, 12, 24, 10), 'repeat_for given with a move counts from the new time');
  await t.run(slash('update-meeting', { name: 'Standup', reminder: '5m' }));
  assert.equal(t.row().repeat_until, utc(2026, 12, 24, 10), 'other changes leave the end alone');
});

test('/update-meeting: apply_to:next moves one meeting and never the end; repeat_for with it is refused', async () => {
  const t = setup();
  await create(t);
  assert.match((await t.run(slash('update-meeting', { name: 'Standup', time: '11:00', apply_to: 'next', repeat_for: '3m' }))).data.content, /Change `repeat_for` with a separate `\/update-meeting`/);
  await t.run(slash('update-meeting', { name: 'Standup', time: '11:00', apply_to: 'next' }));
  assert.deepEqual([t.row().start_at, t.row().regular_start_at, t.row().repeat_until], [utc(2026, 12, 4, 11), FRI_9, utc(2027, 1, 4, 9)]);
});

test('/update-meeting: starting to repeat gets the default end; stopping clears it; repeat_for alone needs a repeating meeting', async () => {
  const t = setup();
  await create(t, { name: 'Once', repeat: undefined });
  assert.match((await t.run(slash('update-meeting', { name: 'Once', repeat_for: '2m' }))).data.content, /pick a `repeat` too/);
  await t.run(slash('update-meeting', { name: 'Once', repeat: 'weekly' }));
  assert.equal(t.row('Once').repeat_until, utc(2027, 1, 4, 9));
  await t.run(slash('update-meeting', { name: 'Once', repeat: 'none' }));
  assert.equal(t.row('Once').repeat_until, null);
  await t.run(slash('update-meeting', { name: 'Once', repeat: 'daily', repeat_for: '2w' }));
  assert.equal(t.row('Once').repeat_until, utc(2026, 12, 18, 9));
});

test('/update-meeting: a series from before repeats had an end keeps none until repeat_for is given', async () => {
  const t = setup();
  await create(t);
  t.db.sql("UPDATE meetings SET repeat_until = NULL WHERE name = 'Standup'");
  const moved = await t.run(slash('update-meeting', { name: 'Standup', time: '10:00' }));
  assert.equal(t.row().repeat_until, null);
  assert.match(moved.data.content, /Repeats: daily, no end date/);
  await t.run(slash('update-meeting', { name: 'Standup', repeat_for: '6m' }));
  assert.equal(t.row().repeat_until, utc(2027, 6, 4, 10));
});

test('/update-meeting: only the creator (or Manage Server) may change repeat_for', async () => {
  const t = setup();
  await create(t);
  const r = await t.run(slash('update-meeting', { name: 'Standup', repeat_for: '1y' }, 'u2'));
  assert.match(r.data.content, /can change `repeat_for`/);
  assert.equal(t.row().repeat_until, utc(2027, 1, 4, 9));
});

// ---------- /cancel-meeting apply_to:next ----------

test('/cancel-meeting apply_to:next on the last meeting of a series says so and changes nothing', async () => {
  const t = setup();
  await create(t, { repeat_for: '2w' }); // ends 18 Dec 09:00, last meeting 17 Dec
  t.db.sql(`UPDATE meetings SET start_at = ${utc(2026, 12, 17, 9)} WHERE name = 'Standup'`);
  const r = await t.run(slash('cancel-meeting', { name: 'Standup', apply_to: 'next' }));
  assert.match(r.data.content, /The next meeting is the last one of the series.*use `\/cancel-meeting` without `apply_to`/);
  assert.deepEqual([t.row().status, t.row().start_at], ['active', utc(2026, 12, 17, 9)]);
  // one before the last still skips to the last
  t.db.sql(`UPDATE meetings SET start_at = ${utc(2026, 12, 16, 9)} WHERE name = 'Standup'`);
  await t.run(slash('cancel-meeting', { name: 'Standup', apply_to: 'next' }));
  assert.equal(t.row().start_at, utc(2026, 12, 17, 9));
});

// ---------- presets ----------

test('presets keep a length; meetings made from them use it unless repeat_for is typed; no length = 1 month', async () => {
  const t = setup();
  const saved = await t.run(slash('add-update-preset', { name: 'Weekly sync', time: '15:00', timezone: 'UTC', repeat: 'weekly', repeat_for: '3m' }));
  assert.match(saved.data.content, /Repeats: weekly for 3 months/);
  assert.match((await t.run(slash('meeting-presets'))).data.content, /weekly for 3 months/);
  await t.run(slash('new-meeting', { name: 'Weekly sync', date: '2026-12-07' }));
  assert.equal(t.row('Weekly sync').repeat_until, utc(2027, 3, 7, 15));
  await t.run(slash('cancel-meeting', { name: 'Weekly sync' }));
  await t.run(slash('new-meeting', { name: 'Weekly sync', date: '2026-12-07', repeat_for: '2w' }));
  assert.equal(t.db.sql("SELECT repeat_until FROM meetings WHERE name = 'Weekly sync' AND status = 'active'")[0].repeat_until, utc(2026, 12, 21, 15));

  const plain = await t.run(slash('add-update-preset', { name: 'Retro', time: '16:00', timezone: 'UTC', repeat: 'weekly' }));
  assert.match(plain.data.content, /Repeats: weekly for 1 month/);
  assert.match((await t.run(slash('add-update-preset', { name: 'Solo', repeat_for: '2m' }))).data.content, /pick a `repeat` too/);
  // a preset's length is not an error when the meeting is made without a repeat: it is simply not used
  await t.run(slash('new-meeting', { name: 'Weekly sync', date: '2026-12-08', repeat: 'none' }));
  assert.equal(t.db.sql("SELECT COUNT(*) AS n FROM meetings WHERE name = 'Weekly sync' AND status = 'active'")[0].n, 1, 'the active one blocks a second');
});

// ---------- Google Calendar ----------

const base = { title: 'Standup', startSec: FRI_9, durationMin: 15, timezone: 'UTC', guests: [], eventId: 'abcde12345' };

test('Google sign-in path: the end is added to the rule; a malformed end is refused; no end = the plain rule', () => {
  assert.deepEqual(buildEventResource({ ...base, rrule: 'RRULE:FREQ=DAILY', until: '20270104T085959Z' }, { isCreate: false }).recurrence, ['RRULE:FREQ=DAILY;UNTIL=20270104T085959Z']);
  assert.deepEqual(buildEventResource({ ...base, rrule: 'RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR', until: '20270104T085959Z' }, { isCreate: false }).recurrence, ['RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;UNTIL=20270104T085959Z']);
  assert.deepEqual(buildEventResource({ ...base, rrule: 'RRULE:FREQ=DAILY', until: null }, { isCreate: false }).recurrence, ['RRULE:FREQ=DAILY']);
  for (const bad of ['2027-01-04', '20270104T085959', '20270104T085959Z;COUNT=9']) {
    assert.throws(() => buildEventResource({ ...base, rrule: 'RRULE:FREQ=DAILY', until: bad }, { isCreate: false }), /unsupported recurrence end/, bad);
  }
});

test('the sync sends the end apart from the rule, and an end set later is sent to Google as an update', async () => {
  const t = setup();
  await create(t);
  t.db.sql(`UPDATE meetings SET gcal_owner_id = 'u1', gcal_event_id = '${EVENT}', gcal_provider = 'oauth', gcal_dirty = 1 WHERE name = 'Standup'`);
  const sent = [];
  const google = { call: async (who, p) => (sent.push(p), { ok: true, eventId: p.eventId, meetLink: '' }), signIn: {} };
  await runCalendarSync({ db: t.db, discord: t.discord, google, nowSec: NOW + 60 });
  assert.deepEqual([sent[0].action, sent[0].rrule, sent[0].until], ['create', 'RRULE:FREQ=DAILY', '20270104T085959Z']);

  const r = await t.run(slash('update-meeting', { name: 'Standup', repeat_for: '2m' }), NOW + 120);
  assert.match(r.data.content, /the Google event will be updated shortly/);
  await runCalendarSync({ db: t.db, discord: t.discord, google, nowSec: NOW + 180 });
  assert.deepEqual([sent[1].action, sent[1].until], ['update', '20270204T085959Z']);
});

test('Code.gs adds the end it is sent and refuses a malformed one (run in a sandbox)', () => {
  const sandbox = { Utilities: { formatDate: () => 'UTC' } };
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(new URL('../Code.gs', import.meta.url), 'utf8'), sandbox);
  const build = (req) => sandbox.buildResource_({ title: 'Standup', startSec: FRI_9, durationMin: 15, timezone: 'UTC', guests: [], ...req }, false);
  assert.deepEqual([...build({ rrule: 'RRULE:FREQ=DAILY', until: '20270104T085959Z' }).recurrence], ['RRULE:FREQ=DAILY;UNTIL=20270104T085959Z']);
  assert.deepEqual([...build({ rrule: 'RRULE:FREQ=DAILY', until: null }).recurrence], ['RRULE:FREQ=DAILY']);
  assert.deepEqual([...build({ rrule: 'RRULE:FREQ=WEEKLY' }).recurrence], ['RRULE:FREQ=WEEKLY'], 'an older Worker sends no until');
  assert.throws(() => build({ rrule: 'RRULE:FREQ=DAILY', until: '2027-01-04' }), /unsupported recurrence end/);
});

test('an Apps Script older than the end date is caught: the meeting keeps an error instead of looking fully synced', () => {
  const m = { repeat: 'weekly', start_at: FRI_9, timezone: 'UTC', gcal_provider: null, repeat_until: utc(2027, 1, 4, 9) };
  assert.match(staleScriptRepeat(m, { ok: true, recurrence: 'RRULE:FREQ=WEEKLY' }), /repeats with no end date/);
  assert.match(staleScriptRepeat(m, { ok: true }), /repeats with no end date/, 'a script from before 2026-11-29 sends nothing back');
  assert.equal(staleScriptRepeat(m, { ok: true, recurrence: 'RRULE:FREQ=WEEKLY;UNTIL=20270104T085959Z' }), null);
  assert.equal(staleScriptRepeat({ ...m, repeat: 'daily' }, { ok: true, recurrence: 'RRULE:FREQ=DAILY;UNTIL=20270104T085959Z' }), null);
  assert.match(staleScriptRepeat({ ...m, repeat: 'daily' }, { ok: true, recurrence: '' }), /saved as a single event/, 'the older problem is still named first');
  assert.equal(staleScriptRepeat({ ...m, repeat_until: null }, { ok: true, recurrence: 'RRULE:FREQ=WEEKLY' }), null, 'a series with no end');
  assert.equal(staleScriptRepeat({ ...m, gcal_provider: 'oauth' }, { ok: true }), null);
});

test('the "add to Google Calendar" link carries the end too', () => {
  const m = { name: 'Standup', start_at: FRI_9, duration_min: 15, guild_id: 'g1', channel_id: 'c1', timezone: 'UTC', repeat: 'daily', repeat_until: utc(2027, 1, 4, 9) };
  assert.equal(new URL(addToCalendarLink(m).url).searchParams.get('recur'), 'RRULE:FREQ=DAILY;UNTIL=20270104T085959Z');
  assert.equal(new URL(addToCalendarLink({ ...m, repeat_until: null }).url).searchParams.get('recur'), 'RRULE:FREQ=DAILY');
});

// ---------- migration 0028 ----------

test('migration 0028 adds the two columns and leaves every existing meeting and preset with no end', () => {
  const dir = new URL('../migrations/', import.meta.url);
  const files = readdirSync(dir).sort();
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const f of files.filter((x) => x < '0028')) db.exec(readFileSync(new URL(f, dir), 'utf8'));
  db.exec("INSERT INTO meetings (guild_id, name, name_key, channel_id, timezone, start_at, created_by, created_at, updated_at, repeat) VALUES ('g', 'A', 'a', 'c', 'UTC', 2000000000, 'u', 1, 1, 'weekly')");
  db.exec("INSERT INTO presets (guild_id, name, name_key, created_by, created_at, updated_at, repeat) VALUES ('g', 'P', 'p', 'u', 1, 1, 'weekly')");
  db.exec(readFileSync(new URL(files.find((x) => x.startsWith('0028')), dir), 'utf8'));
  assert.equal(db.prepare('SELECT repeat_until FROM meetings').get().repeat_until, null);
  assert.equal(db.prepare('SELECT repeat_for FROM presets').get().repeat_for, null);
});

// ---------- found in review ----------

test('moving a whole series across a daylight-saving change keeps the end on its wall-clock time (no extra meeting)', async () => {
  const t = setup();
  const OCT = utc(2026, 10, 1, 12);
  // Mon 26 Oct 2026 09:00 New York (EDT, 13:00 UTC), weekly for 2 weeks: Oct 26 and Nov 2, the end is Nov 9 09:00 (EST, 14:00 UTC)
  await t.run(slash('new-meeting', { name: 'Standup', date: '2026-10-26', time: '09:00', timezone: 'America/New_York', repeat: 'weekly', repeat_for: '2w' }), OCT);
  assert.equal(t.row().repeat_until, utc(2026, 11, 9, 14));
  // a week later, past the change on Sun 1 Nov: the meetings are Nov 2 and Nov 9, the end Nov 16 09:00 EST, not 10:00
  await t.run(slash('update-meeting', { name: 'Standup', date: '2026-11-02' }), OCT);
  assert.equal(t.row().repeat_until, utc(2026, 11, 16, 14));
  assert.equal(lastOccurrence(t.row().start_at, 'weekly', 'America/New_York', t.row().repeat_until), utc(2026, 11, 9, 14));
  // and back again across the same change
  await t.run(slash('update-meeting', { name: 'Standup', date: '2026-10-26' }), OCT);
  assert.equal(t.row().repeat_until, utc(2026, 11, 9, 14));
});

test('a last meeting moved on its own (apply_to:next) is shown at its moved time', async () => {
  const t = setup();
  await create(t, { repeat_for: '2w' }); // ends 18 Dec 09:00, last meeting 17 Dec
  t.db.sql(`UPDATE meetings SET start_at = ${utc(2026, 12, 17, 9)} WHERE name = 'Standup'`);
  const r = await t.run(slash('update-meeting', { name: 'Standup', time: '11:00', apply_to: 'next' }));
  assert.match(r.data.content, new RegExp(`Repeats: daily, last meeting <t:${utc(2026, 12, 17, 11)}:D>`));
});
