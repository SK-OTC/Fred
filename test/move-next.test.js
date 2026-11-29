// /update-meeting apply_to (2026-11-29): move only the next meeting of a repeating series, or all of them; the scheduler, the
// Google Calendar sync of one occurrence (both routes) and migration 0023.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { handleInteraction } from '../src/commands.js';
import { runDueJobs } from '../src/scheduler.js';
import { runCalendarSync } from '../src/calendar-sync.js';
import { createGoogleCalendarClient } from '../src/google-calendar.js';
import { saveRefreshToken } from '../src/calendar-connections.js';
import { COMMANDS } from '../src/definitions.js';
import { ACCESS, createFakeGoogle } from './helpers/google-api.js';
import { createFakeDiscord, createTestDb } from './helpers/d1.js';

const utc = (y, m, d, h = 0, mi = 0) => Date.UTC(y, m - 1, d, h, mi) / 1000;
const NOW = utc(2026, 11, 25, 12); // Wed 25 Nov 2026, 12:00 UTC
const THU_9 = utc(2026, 11, 26, 9);
const toOptions = (opts) => Object.entries(opts).map(([name, value]) => ({ name, value, type: 3 }));
const slash = (name, opts = {}, user = 'u1') => ({ type: 2, guild_id: 'g1', channel_id: 'c1', member: { user: { id: user }, permissions: '0' }, data: { name, options: toOptions(opts) } });

function setup() {
  const db = createTestDb();
  const discord = createFakeDiscord();
  const run = (i, nowSec = NOW) => handleInteraction(i, { db, discord, nowSec });
  const row = (name = 'Standup') => db.sql('SELECT * FROM meetings WHERE name = ?', name)[0];
  const pendingStarts = (id) => db.sql("SELECT fire_at FROM jobs WHERE meeting_id = ? AND kind = 'start' AND status = 'pending'", id).map((j) => j.fire_at);
  return { db, discord, run, row, pendingStarts };
}
const create = (t, extra = {}) => t.run(slash('new-meeting', { name: 'Standup', date: '2026-11-26', time: '09:00', timezone: 'UTC', repeat: 'daily', ...extra }));
const update = (t, opts, nowSec) => t.run(slash('update-meeting', { name: 'Standup', ...opts }), nowSec);

test('the option: "This and all later meetings" (default) or "Only the next meeting", on /update-meeting only', () => {
  const opt = COMMANDS.find((c) => c.name === 'update-meeting').options.find((o) => o.name === 'apply_to');
  assert.deepEqual(opt.choices.map((c) => [c.name, c.value]), [['This and all later meetings', 'all'], ['Only the next meeting', 'next']]);
  assert.ok(!COMMANDS.find((c) => c.name === 'new-meeting').options.some((o) => o.name === 'apply_to'));
});

test('apply_to:next moves only the next meeting; after it happens the series goes on at its usual time', async () => {
  const t = setup();
  await create(t);
  const r = await update(t, { time: '11:00', apply_to: 'next' });
  assert.match(r.data.content, /Meeting updated/);
  assert.match(r.data.content, new RegExp(`Only the next meeting moves \\(its usual time is <t:${THU_9}:F>\\)\\. The meetings after it keep their usual time\\.`));
  const m = t.row();
  assert.deepEqual([m.start_at, m.regular_start_at, m.gcal_instance_move], [utc(2026, 11, 26, 11), THU_9, 0]);
  assert.deepEqual(t.pendingStarts(m.id), [utc(2026, 11, 26, 11)], 'the start message moved with it');

  await runDueJobs({ db: t.db, discord: t.discord, nowSec: utc(2026, 11, 26, 11) + 30 });
  const after = t.row();
  assert.deepEqual([after.start_at, after.regular_start_at], [utc(2026, 11, 27, 9), null], 'Friday at 09:00 again; the move is forgotten');
});

test('apply_to:next keeps the moved meeting before the one after it; earlier is fine, and so is a weekend for a weekdays series', async () => {
  const t = setup();
  await create(t);
  const late = await update(t, { date: '2026-11-27', apply_to: 'next' });
  assert.match(late.data.content, new RegExp(`has to stay before the one after it \\(<t:${utc(2026, 11, 27, 9)}:F>\\)`));
  assert.equal(t.row().regular_start_at, null, 'nothing changed');
  assert.match((await update(t, { time: '08:00', apply_to: 'next' })).data.content, /Only the next meeting moves/);
  // moved earlier: after it, the series still skips its own Thursday 09:00 and goes on on Friday
  await runDueJobs({ db: t.db, discord: t.discord, nowSec: utc(2026, 11, 26, 8) + 30 });
  assert.equal(t.row().start_at, utc(2026, 11, 27, 9));

  const w = setup();
  await w.run(slash('new-meeting', { name: 'Standup', date: '2026-11-27', time: '09:00', timezone: 'UTC', repeat: 'weekdays' })); // Fri
  const sat = await update(w, { date: '2026-11-28', apply_to: 'next' });
  assert.match(sat.data.content, /Only the next meeting moves/, 'a one-off move may land on a weekend');
  assert.equal(w.row().start_at, utc(2026, 11, 28, 9));
});

test('apply_to:next needs a date or time, and only changes that: other options are refused, nothing is saved', async () => {
  const t = setup();
  await create(t);
  assert.match((await update(t, { apply_to: 'next' })).data.content, /give it a new `date` or `time`/);
  assert.match((await update(t, { apply_to: 'next', reminder: '5m' })).data.content, /give it a new `date` or `time`/);
  const mixed = await update(t, { time: '10:00', apply_to: 'next', location: 'Room 2', reminder: '5m' });
  assert.match(mixed.data.content, /only moves the next meeting's date or time\. Change `location`, `reminder` with a separate `\/update-meeting`/);
  assert.match((await update(t, { time: '10:00', apply_to: 'next', timezone: 'Europe/Paris' })).data.content, /Change `timezone`/);
  const m = t.row();
  assert.deepEqual([m.start_at, m.regular_start_at, m.location], [THU_9, null, null]);
});

test('apply_to:all (and no apply_to) moves the series and replaces an earlier move of the next meeting; time alone keeps the series date', async () => {
  const t = setup();
  await create(t);
  await update(t, { date: '2026-11-26', time: '15:00', apply_to: 'next' });
  const r = await update(t, { time: '10:00' }); // the default is all
  assert.match(r.data.content, /Every meeting moves to the new time, including the next one that had been moved on its own\./);
  const m = t.row();
  assert.deepEqual([m.start_at, m.regular_start_at], [utc(2026, 11, 26, 10), null]);
  assert.match((await update(t, { time: '10:30', apply_to: 'all' })).data.content, /Meeting updated/);
  assert.equal(t.row().start_at, utc(2026, 11, 26, 10, 30));
  // a change that does not touch the time keeps a move of the next meeting
  await update(t, { time: '12:00', apply_to: 'next' });
  await update(t, { location: 'Room 2' });
  assert.deepEqual([t.row().start_at, t.row().regular_start_at], [utc(2026, 11, 26, 12), utc(2026, 11, 26, 10, 30)]);
});

test('moving the next meeting back to its usual time says so; a one-off meeting ignores apply_to', async () => {
  const t = setup();
  await create(t);
  await update(t, { time: '11:00', apply_to: 'next' });
  assert.match((await update(t, { time: '09:00', apply_to: 'next' })).data.content, /Only the next meeting changed: it is back at its usual time\./);
  assert.equal(t.row().start_at, THU_9);

  const once = setup();
  await create(once, { repeat: 'none' });
  const r = await update(once, { time: '11:00', apply_to: 'next' });
  assert.doesNotMatch(r.data.content, /Only the next meeting/);
  assert.deepEqual([once.row().start_at, once.row().regular_start_at], [utc(2026, 11, 26, 11), null]);
});

// ---------- Google Calendar ----------

function syncedSetup({ created = 1, dirty = 0 } = {}) {
  const t = setup();
  return create(t).then(() => {
    t.db.sql(
      `UPDATE meetings SET gcal_owner_id = 'u1', gcal_event_id = 'v0123456789abcdefghijklmn', gcal_provider = 'oauth', gcal_created = ${created}, gcal_dirty = ${dirty} WHERE name = 'Standup'`,
    );
    return t;
  });
}

test('synced: apply_to:next asks the sync to move that one Google occurrence; the sync sends originalStart and the new time', async () => {
  const t = await syncedSetup();
  const r = await update(t, { time: '11:00', apply_to: 'next' });
  assert.match(r.data.content, /Calendar: only that meeting will be moved in Google Calendar shortly/);
  const m = t.row();
  assert.deepEqual([m.gcal_instance_move, m.gcal_dirty], [1, 1]);

  const sent = [];
  const google = { call: async (who, payload) => (sent.push(payload), { ok: true, eventId: payload.eventId, instanceId: 'inst1', moved: true }), signIn: {} };
  const s = await runCalendarSync({ db: t.db, discord: t.discord, google, nowSec: NOW + 60 });
  assert.equal(s.moved, 1);
  assert.deepEqual(
    [sent[0].action, sent[0].eventId, sent[0].originalStartSec, sent[0].startSec, sent[0].durationMin, sent[0].timezone, sent[0].sendInvites],
    ['move_instance', 'v0123456789abcdefghijklmn', THU_9, utc(2026, 11, 26, 11), 60, 'UTC', true],
  );
  assert.equal(sent[0].title, undefined, 'nothing about the series is sent');
  const after = t.row();
  assert.deepEqual([after.gcal_instance_move, after.gcal_dirty, after.gcal_error], [0, 0, null]);

  // a later change of the series sends the series with its own time, not the moved one
  await update(t, { location: 'Room 2' });
  await runCalendarSync({ db: t.db, discord: t.discord, google, nowSec: NOW + 120 });
  assert.deepEqual([sent[1].action, sent[1].startSec, sent[1].location], ['update', THU_9, 'Room 2']);
});

test('synced: changes wait for each other, a not-yet-created event cannot have one meeting moved, and a failed move is dropped with a reason', async () => {
  const pending = await syncedSetup({ dirty: 1 });
  assert.match((await update(pending, { time: '11:00', apply_to: 'next' })).data.content, /still being sent to Google Calendar/);

  const t = await syncedSetup();
  await update(t, { time: '11:00', apply_to: 'next' });
  assert.match((await update(t, { location: 'Room 2' })).data.content, /still being sent to Google Calendar/, 'a series change waits for the move');

  const notYet = await syncedSetup({ created: 0 });
  assert.match((await update(notYet, { time: '11:00', apply_to: 'next' })).data.content, /has not been created yet/);

  // an Apps Script that does not know the action yet
  const old = await syncedSetup();
  old.db.sql("UPDATE meetings SET gcal_provider = NULL WHERE name = 'Standup'");
  old.db.sql("INSERT INTO calendar_accounts (user_id, script_url, account_email, connected_at) VALUES ('u1', 'https://script.google.com/macros/s/x/exec', 'pm@gmail.com', 1)");
  await update(old, { time: '11:00', apply_to: 'next' });
  const bridge = { call: async () => ({ ok: false, retryable: false, error: 'unknown action' }) };
  await runCalendarSync({ db: old.db, discord: old.discord, bridge, nowSec: NOW + 60 });
  const m = old.row();
  assert.equal(m.gcal_instance_move, 0, 'dropped, so a later change is not taken for it');
  assert.match(m.gcal_error, /older than "move only the next meeting"/);
  assert.equal(m.start_at, utc(2026, 11, 26, 11), 'Discord keeps the move');
});

test('Google sign-in route: the occurrence is found by its original start on the bot\'s own event, then only it is patched', async () => {
  const db = createTestDb();
  const encKey = randomBytes(32).toString('base64');
  await saveRefreshToken({ db, encKey, discordUserId: 'u1', teamId: 'g1', googleEmail: 'pm@gmail.com', refreshToken: 'r-token', nowSec: NOW });
  const google = createFakeGoogle();
  const client = createGoogleCalendarClient({ db, config: { clientId: 'cid', clientSecret: 'cs', encKey }, fetchImpl: google.fetchImpl, sleep: async () => {} });
  const p = { action: 'move_instance', eventId: 'v0123456789abcdefghijklmn', originalStartSec: THU_9, startSec: utc(2026, 11, 26, 11), durationMin: 30, timezone: 'Europe/London', sendInvites: true };

  google.force({ body: { items: [{ id: 'v0123456789abcdefghijklmn_20261126T090000Z', status: 'confirmed', originalStartTime: { dateTime: '2026-11-26T09:00:00Z' } }] } }, { body: { id: 'v0123456789abcdefghijklmn_20261126T090000Z' } });
  const r = await client.call({ ownerId: 'u1', teamId: 'g1', nowSec: NOW }, p);
  assert.deepEqual(r, { ok: true, eventId: p.eventId, instanceId: 'v0123456789abcdefghijklmn_20261126T090000Z', moved: true });
  const [list, patchCall] = google.calls;
  assert.equal(list.method, 'GET');
  assert.equal(list.url.pathname, '/calendar/v3/calendars/primary/events/v0123456789abcdefghijklmn/instances');
  assert.deepEqual([list.url.searchParams.get('originalStart'), list.url.searchParams.get('maxResults')], ['2026-11-26T09:00:00Z', '1']);
  assert.equal(list.headers.Authorization, `Bearer ${ACCESS}`);
  assert.equal(patchCall.method, 'PATCH');
  assert.equal(patchCall.url.pathname, '/calendar/v3/calendars/primary/events/v0123456789abcdefghijklmn_20261126T090000Z');
  assert.equal(patchCall.url.searchParams.get('sendUpdates'), 'all');
  assert.deepEqual(patchCall.body, {
    start: { dateTime: '2026-11-26T11:00:00.000Z', timeZone: 'Europe/London' },
    end: { dateTime: '2026-11-26T11:30:00.000Z', timeZone: 'Europe/London' },
  });

  // Google answers with another occurrence (or none): nothing is patched
  for (const items of [[], [{ id: 'x', originalStartTime: { dateTime: '2026-11-27T09:00:00Z' } }], [{ id: 'x' }]]) {
    const before = google.calls.length;
    google.force({ body: { items } });
    const miss = await client.call({ ownerId: 'u1', teamId: 'g1', nowSec: NOW }, p);
    assert.deepEqual([miss.ok, miss.retryable], [false, false]);
    assert.match(miss.error, /not found in the series/);
    assert.equal(google.calls.length, before + 1, 'only the lookup, no patch');
  }
});

test('Code.gs knows the same move (and an older copy answers "unknown action", which the bot explains)', () => {
  const src = readFileSync(new URL('../Code.gs', import.meta.url), 'utf8');
  assert.match(src, /if \(req\.action === 'move_instance'\) return json_\(moveInstance_\(calendarId, req\)\);/);
  assert.match(src, /Calendar\.Events\.instances\(calendarId, req\.eventId, \{ originalStart: iso, maxResults: 1 \}\)/);
  assert.match(src, /at !== original \* 1000/, 'the occurrence must be the one asked for');
  assert.doesNotThrow(() => new Function(src));
});
