// Daily and Weekdays repeats (2026-11-29): the next occurrence, the Google recurrence rule, the commands, the scheduler, the
// Apps Script version check and migration 0022.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPEATS, isWeekendLocal, localWeekday, nextOccurrence, repeatLabel, rruleFor } from '../src/repeat.js';
import { handleInteraction } from '../src/commands.js';
import { runDueJobs } from '../src/scheduler.js';
import { insertMeeting, nameKey, replaceJobs } from '../src/store.js';
import { buildEventResource } from '../src/google-calendar.js';
import { staleScriptRepeat } from '../src/calendar-sync.js';
import { addToCalendarLink } from '../src/calendar-failure.js';
import { COMMANDS } from '../src/definitions.js';
import { createFakeDiscord, createTestDb } from './helpers/d1.js';

const utc = (y, m, d, h = 0, mi = 0) => Date.UTC(y, m - 1, d, h, mi) / 1000;
const local = (sec, tz) => new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(sec * 1000));

// ---------- the rules ----------

test('nextOccurrence: daily is the next day at the same local time, across a DST change', () => {
  const tz = 'America/Chicago';
  const sat = utc(2026, 10, 31, 14); // Sat 31 Oct 2026, 09:00 CDT; clocks go back on Sun 1 Nov
  const sun = nextOccurrence(sat, 'daily', tz, sat);
  assert.equal(local(sun, tz), 'Sun, 01/11/2026, 09:00');
  assert.equal(sun - sat, 25 * 3600, 'the clocks went back, so this day is 25 hours long');
  assert.equal(local(nextOccurrence(sun, 'daily', tz, sun), tz), 'Mon, 02/11/2026, 09:00');
});

test('nextOccurrence: weekdays skips Saturday and Sunday in the meeting zone; weekly adds 7 days; none is null', () => {
  const tz = 'Europe/London';
  const fri = utc(2026, 11, 27, 9, 30); // Fri 27 Nov 2026, 09:30 GMT
  assert.equal(local(nextOccurrence(fri, 'weekdays', tz, fri), tz), 'Mon, 30/11/2026, 09:30');
  const mon = utc(2026, 11, 30, 9, 30);
  assert.equal(local(nextOccurrence(mon, 'weekdays', tz, mon), tz), 'Tue, 01/12/2026, 09:30');
  assert.equal(local(nextOccurrence(fri, 'weekly', tz, fri), tz), 'Fri, 04/12/2026, 09:30');
  assert.equal(nextOccurrence(fri, 'none', tz, fri), null);
  assert.equal(nextOccurrence(fri, 'monthly', tz, fri), null, 'an unknown repeat never loops');
  assert.deepEqual(REPEATS, ['none', 'daily', 'weekdays', 'weekly']);
});

test('nextOccurrence: weekdays is decided on the meeting zone calendar, not on UTC', () => {
  // Friday 18:00 in Los Angeles is already Saturday in UTC: it is still a weekday meeting, and the next one is Monday 18:00 there.
  const tz = 'America/Los_Angeles';
  const fri = utc(2026, 11, 28, 2); // Sat 28 Nov 02:00 UTC = Fri 27 Nov 18:00 PST
  assert.equal(localWeekday(fri, tz), 5);
  assert.equal(isWeekendLocal(fri, tz), false);
  assert.equal(local(nextOccurrence(fri, 'weekdays', tz, fri), tz), 'Mon, 30/11/2026, 18:00');
});

test('nextOccurrence: a series that fell behind resumes at the next future occurrence, never in the past', () => {
  const tz = 'UTC';
  const start = utc(2026, 1, 5, 9); // Mon 5 Jan 2026
  const now = utc(2026, 11, 28, 12); // Sat 28 Nov, months later
  assert.equal(local(nextOccurrence(start, 'daily', tz, now), tz), 'Sun, 29/11/2026, 09:00');
  assert.equal(local(nextOccurrence(start, 'weekdays', tz, now), tz), 'Mon, 30/11/2026, 09:00');
  assert.equal(local(nextOccurrence(start, 'weekly', tz, now), tz), 'Mon, 30/11/2026, 09:00');
  const justBefore = utc(2026, 11, 30, 8, 59);
  assert.equal(nextOccurrence(start, 'daily', tz, justBefore), utc(2026, 11, 30, 9), 'the same day when it is still ahead');
});

test('nextOccurrence: a time skipped by the spring DST gap is moved for that day only, not for the rest of the series', () => {
  const tz = 'Europe/London'; // 01:00-02:00 does not exist on Sun 28 Mar 2027
  const sat = utc(2027, 3, 27, 1, 30); // Sat 27 Mar 01:30 GMT
  const sun = nextOccurrence(sat, 'daily', tz, sat);
  assert.notEqual(local(sun, tz), 'Sun, 28/03/2027, 01:30', 'that time does not exist');
  assert.equal(local(nextOccurrence(sat, 'daily', tz, sun), tz), 'Mon, 29/03/2027, 01:30', 'counted from the series, it comes back to 01:30');
});

test('rruleFor: daily, weekly and weekdays; weekdays moves to the UTC days for a fixed offset sent to Google as UTC', () => {
  assert.equal(rruleFor('daily', utc(2026, 11, 30, 9), 'Europe/London'), 'RRULE:FREQ=DAILY');
  assert.equal(rruleFor('weekly', utc(2026, 11, 30, 9), 'Europe/London'), 'RRULE:FREQ=WEEKLY');
  assert.equal(rruleFor('weekdays', utc(2026, 11, 30, 9), 'Europe/London'), 'RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR');
  assert.equal(rruleFor('weekdays', utc(2026, 11, 28, 2), 'America/Los_Angeles'), 'RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR', 'a named zone: Google uses it');
  // Mon 20:00 at -05:00 is Tue 01:00 UTC
  assert.equal(rruleFor('weekdays', utc(2026, 12, 1, 1), '-05:00'), 'RRULE:FREQ=WEEKLY;BYDAY=TU,WE,TH,FR,SA');
  // Mon 07:00 at +09:00 is Sun 22:00 UTC
  assert.equal(rruleFor('weekdays', utc(2026, 11, 29, 22), '+09:00'), 'RRULE:FREQ=WEEKLY;BYDAY=SU,MO,TU,WE,TH');
  assert.equal(rruleFor('weekdays', utc(2026, 11, 30, 12), '+03:00'), 'RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR', 'same day in UTC: no move');
  assert.equal(rruleFor('none', 1, 'UTC'), null);
});

test('repeatLabel and the repeat choices on the commands', () => {
  assert.deepEqual(['none', 'daily', 'weekdays', 'weekly'].map(repeatLabel), ['', 'daily', 'weekdays (Mon-Fri)', 'weekly']);
  for (const name of ['new-meeting', 'update-meeting', 'add-update-preset']) {
    const opt = COMMANDS.find((c) => c.name === name).options.find((o) => o.name === 'repeat');
    assert.deepEqual(opt.choices.map((c) => c.value), ['none', 'daily', 'weekdays', 'weekly'], name);
  }
});

// ---------- the commands ----------

const NOW = utc(2026, 11, 25, 12); // Wed 25 Nov 2026
const toOptions = (opts) => Object.entries(opts).map(([name, value]) => ({ name, value, type: 3 }));
const slash = (name, opts = {}) => ({ type: 2, guild_id: 'g1', channel_id: 'c1', member: { user: { id: 'u1' }, permissions: '0' }, data: { name, options: toOptions(opts) } });
function setup() {
  const db = createTestDb();
  const discord = createFakeDiscord();
  const run = (i) => handleInteraction(i, { db, discord, nowSec: NOW });
  return { db, discord, run };
}
const rows = (db) => db.sql('SELECT name, repeat, start_at FROM meetings ORDER BY id');

test('/new-meeting: daily and weekdays are saved and described; a weekdays series cannot start on a weekend', async () => {
  const t = setup();
  const d = await t.run(slash('new-meeting', { name: 'Standup', date: '2026-11-26', time: '09:00', timezone: 'Europe/London', repeat: 'daily' }));
  assert.match(d.data.content, /Repeats: daily/);
  const w = await t.run(slash('new-meeting', { name: 'Check-in', date: '2026-11-27', time: '09:00', timezone: 'Europe/London', repeat: 'weekdays' }));
  assert.match(w.data.content, /Repeats: weekdays \(Mon-Fri\)/);
  const sat = await t.run(slash('new-meeting', { name: 'Weekend', date: '2026-11-28', time: '09:00', timezone: 'Europe/London', repeat: 'weekdays' }));
  assert.match(sat.data.content, /must start on a weekday/);
  assert.deepEqual(rows(t.db).map((r) => [r.name, r.repeat]), [['Standup', 'daily'], ['Check-in', 'weekdays']]);
  const list = (await t.run(slash('upcoming-meetings'))).data.content;
  assert.match(list, /Standup.*daily/);
  assert.match(list, /Check-in.*weekdays \(Mon-Fri\)/);
});

test('/update-meeting: a weekdays series cannot be moved to, or switched to weekdays on, a weekend', async () => {
  const t = setup();
  await t.run(slash('new-meeting', { name: 'Check-in', date: '2026-11-27', time: '09:00', timezone: 'Europe/London', repeat: 'weekdays' }));
  assert.match((await t.run(slash('update-meeting', { name: 'Check-in', date: '2026-11-29' }))).data.content, /must start on a weekday/);
  assert.match((await t.run(slash('update-meeting', { name: 'Check-in', date: '2026-11-30' }))).data.content, /Meeting updated|updated/i);
  await t.run(slash('new-meeting', { name: 'Saturday club', date: '2026-11-28', time: '10:00', timezone: 'Europe/London' }));
  assert.match((await t.run(slash('update-meeting', { name: 'Saturday club', repeat: 'weekdays' }))).data.content, /must start on a weekday/);
  assert.match((await t.run(slash('update-meeting', { name: 'Saturday club', repeat: 'daily' }))).data.content, /Repeats: daily/);
  // a change that does not touch the time or the repeat is never blocked by it
  assert.doesNotMatch((await t.run(slash('update-meeting', { name: 'Check-in', reminder: '5m' }))).data.content, /must start on a weekday/);
});

// ---------- the scheduler ----------

async function seed(db, over) {
  const m = { guild_id: 'g1', name: 'Sync', channel_id: 'c1', location: null, timezone: 'UTC', reminder_minutes: 0, role_id: null, created_by: 'u1', ...over };
  m.name_key = nameKey(m.name);
  m.id = await insertMeeting(db, m, over.start_at - 3600);
  await replaceJobs(db, m, over.start_at - 3600);
  return m;
}

test('scheduler: after the start message a daily meeting moves to tomorrow and a weekdays one from Friday to Monday', async () => {
  const db = createTestDb();
  const discord = createFakeDiscord();
  const fri = utc(2026, 11, 27, 9);
  await seed(db, { name: 'Daily', start_at: fri, repeat: 'daily' });
  await seed(db, { name: 'Weekdays', start_at: fri, repeat: 'weekdays' });
  await runDueJobs({ db, discord, nowSec: fri + 30 });
  const after = db.sql("SELECT name, start_at, status FROM meetings ORDER BY id");
  assert.deepEqual(after.map((r) => [r.name, local(r.start_at, 'UTC'), r.status]), [
    ['Daily', 'Sat, 28/11/2026, 09:00', 'active'],
    ['Weekdays', 'Mon, 30/11/2026, 09:00', 'active'],
  ]);
  const pending = db.sql("SELECT meeting_id, fire_at FROM jobs WHERE status = 'pending' ORDER BY meeting_id");
  assert.deepEqual(pending.map((j) => j.fire_at), [utc(2026, 11, 28, 9), utc(2026, 11, 30, 9)], 'the next start messages are queued');
});

// ---------- Google Calendar ----------

const base = { title: 'Standup', startSec: utc(2026, 11, 30, 9), durationMin: 15, timezone: 'Europe/London', guests: [], eventId: 'abcde12345' };

test('the Google event gets the rule the Worker sends; only the rules the Worker makes are accepted', () => {
  assert.deepEqual(buildEventResource({ ...base, repeat: 'weekdays', rrule: 'RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR' }, { isCreate: false }).recurrence, ['RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR']);
  assert.deepEqual(buildEventResource({ ...base, repeat: 'daily', rrule: 'RRULE:FREQ=DAILY' }, { isCreate: false }).recurrence, ['RRULE:FREQ=DAILY']);
  assert.equal(buildEventResource({ ...base, repeat: 'none', rrule: null }, { isCreate: false }).recurrence, undefined);
  assert.deepEqual(buildEventResource({ ...base, repeat: 'weekly' }, { isCreate: false }).recurrence, ['RRULE:FREQ=WEEKLY'], 'an older caller with only repeat');
  for (const bad of ['RRULE:FREQ=DAILY;COUNT=1000000', 'RRULE:FREQ=WEEKLY;BYDAY=XX', 'EXDATE:20261130', 'RRULE:FREQ=WEEKLY\nEXDATE:1']) {
    assert.throws(() => buildEventResource({ ...base, repeat: 'daily', rrule: bad }, { isCreate: false }), /unsupported recurrence rule/, bad);
  }
});

test('an Apps Script older than the new repeats is caught: the meeting keeps an error instead of looking synced', () => {
  const m = { repeat: 'weekdays', start_at: base.startSec, timezone: 'Europe/London', gcal_provider: null };
  assert.match(staleScriptRepeat(m, { ok: true }), /older than the daily and weekdays repeats/, 'an old script sends no recurrence back');
  assert.match(staleScriptRepeat(m, { ok: true, recurrence: '' }), /saved as a single event/);
  assert.equal(staleScriptRepeat(m, { ok: true, recurrence: 'RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR' }), null, 'the current Code.gs');
  assert.equal(staleScriptRepeat({ ...m, repeat: 'weekly' }, { ok: true }), null, 'weekly worked with every version');
  assert.equal(staleScriptRepeat({ ...m, gcal_provider: 'oauth' }, { ok: true }), null, 'the Google sign-in path sends the rule itself');
});

test('Code.gs uses the rule it is sent, checks its shape, and says which rule it saved', () => {
  const src = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../Code.gs'), 'utf8');
  assert.match(src, /if \(req\.rrule\) \{/);
  assert.match(src, /throw new Error\('unsupported recurrence rule'\)/);
  assert.match(src, /recurrence: rule \};/);
});

test('the "add to Google Calendar" link carries the same rule', () => {
  const m = { name: 'Standup', start_at: base.startSec, duration_min: 15, guild_id: 'g1', channel_id: 'c1', timezone: 'Europe/London', repeat: 'weekdays' };
  assert.equal(new URL(addToCalendarLink(m).url).searchParams.get('recur'), 'RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR');
  assert.equal(new URL(addToCalendarLink({ ...m, repeat: 'none' }).url).searchParams.get('recur'), null);
});

// ---------- migration 0022 ----------

test('migration 0022 allows the new repeats and keeps every meeting, preset, job and id counter (foreign keys on)', () => {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../migrations');
  const files = readdirSync(dir).sort();
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const f of files.filter((x) => x < '0022')) db.exec(readFileSync(path.join(dir, f), 'utf8'));
  db.exec(`INSERT INTO meetings (guild_id, name, name_key, channel_id, timezone, start_at, created_by, created_at, updated_at, repeat, gcal_event_id, recording_setup)
           VALUES ('g', 'A', 'a', 'c', 'UTC', 2000000000, 'u', 1, 1, 'weekly', 'ev1', 'Sales'), ('g', 'B', 'b', 'c', 'UTC', 2000000000, 'u', 1, 1, 'none', NULL, NULL),
                  ('g', 'C', 'c', 'c', 'UTC', 2000000000, 'u', 1, 1, 'none', NULL, NULL)`);
  db.exec("DELETE FROM meetings WHERE name = 'C'");
  db.exec(`INSERT INTO jobs (meeting_id, kind, fire_at, run_after, status, attempts, last_error) VALUES (1, 'reminder', 1999999100, 1999999100, 'pending', 0, NULL), (1, 'start', 2000000000, 2000000000, 'failed', 3, 'Missing Access'), (2, 'start', 2000000000, 2000000000, 'pending', 0, NULL)`);
  db.exec("INSERT INTO presets (guild_id, name, name_key, created_by, created_at, updated_at, repeat) VALUES ('g', 'P', 'p', 'u', 1, 1, 'weekly')");
  const before = { meetings: db.prepare('SELECT * FROM meetings ORDER BY id').all(), jobs: db.prepare('SELECT * FROM jobs ORDER BY id').all(), presets: db.prepare('SELECT * FROM presets').all() };

  db.exec(readFileSync(path.join(dir, files.find((x) => x.startsWith('0022'))), 'utf8'));
  for (const f of files.filter((x) => x > '0022')) db.exec(readFileSync(path.join(dir, f), 'utf8'));

  const strip = (rows) => rows.map((r) => ({ ...r }));
  const keep = (rows, cols) => rows.map((r) => Object.fromEntries(cols.map((c) => [c, r[c]])));
  const mCols = Object.keys(before.meetings[0]);
  assert.deepEqual(keep(strip(db.prepare('SELECT * FROM meetings ORDER BY id').all()), mCols), strip(before.meetings), 'meetings unchanged');
  assert.deepEqual(strip(db.prepare('SELECT * FROM jobs ORDER BY id').all()), strip(before.jobs), 'every job is back, unchanged');
  assert.deepEqual(keep(strip(db.prepare('SELECT * FROM presets').all()), Object.keys(before.presets[0])), strip(before.presets));
  assert.equal(db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'meetings'").get().seq, 3, 'the deleted meeting id 3 is never reused');
  db.exec("INSERT INTO meetings (guild_id, name, name_key, channel_id, timezone, start_at, created_by, created_at, updated_at, repeat) VALUES ('g', 'D', 'd', 'c', 'UTC', 1, 'u', 1, 1, 'weekdays')");
  assert.equal(db.prepare("SELECT id FROM meetings WHERE name = 'D'").get().id, 4);
  db.exec("UPDATE presets SET repeat = 'daily'");
  assert.throws(() => db.exec("UPDATE meetings SET repeat = 'monthly' WHERE id = 1"), /CHECK/);
  assert.throws(() => db.exec("INSERT INTO meetings (guild_id, name, name_key, channel_id, timezone, start_at, created_by, created_at, updated_at) VALUES ('g', 'A', 'a', 'c', 'UTC', 1, 'u', 1, 1)"), /UNIQUE/, 'the active-name index is back');
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'meetings_gcal_pending'").get(), 'the sync index is back');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE '%backup%' OR name LIKE '%_new'").get().n, 0, 'no helper tables left');
  db.exec('DELETE FROM meetings WHERE id = 1');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs WHERE meeting_id = 1').get().n, 0, 'jobs still go with their meeting');
});
