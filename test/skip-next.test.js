// /cancel-meeting apply_to:next (2026-11-29): cancel only the next meeting of a repeating series; the series goes on. The scheduler,
// the Google Calendar sync of one cancelled occurrence (both routes) and migration 0024.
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
import { createFakeGoogle } from './helpers/google-api.js';
import { createFakeDiscord, createTestDb } from './helpers/d1.js';

const utc = (y, m, d, h = 0, mi = 0) => Date.UTC(y, m - 1, d, h, mi) / 1000;
const NOW = utc(2026, 11, 25, 12); // Wed 25 Nov 2026, 12:00 UTC
const THU_9 = utc(2026, 11, 26, 9);
const FRI_9 = utc(2026, 11, 27, 9);
const toOptions = (opts) => Object.entries(opts).map(([name, value]) => ({ name, value, type: 3 }));
const slash = (name, opts = {}, user = 'u1') => ({ type: 2, guild_id: 'g1', channel_id: 'c1', member: { user: { id: user }, permissions: '0' }, data: { name, options: toOptions(opts) } });
const EVENT = 'v0123456789abcdefghijklmn';

function setup() {
  const db = createTestDb();
  const discord = createFakeDiscord();
  const run = (i, nowSec = NOW) => handleInteraction(i, { db, discord, nowSec });
  const row = (name = 'Standup') => db.sql('SELECT * FROM meetings WHERE name = ?', name)[0];
  const pending = (id) => db.sql("SELECT kind, fire_at FROM jobs WHERE meeting_id = ? AND status = 'pending' ORDER BY fire_at", id).map((j) => [j.kind, j.fire_at]);
  return { db, discord, run, row, pending };
}
const create = (t, extra = {}) => t.run(slash('new-meeting', { name: 'Standup', date: '2026-11-26', time: '09:00', timezone: 'UTC', repeat: 'daily', reminder: '10m', ...extra }));
const skip = (t, opts = {}, nowSec, user) => t.run(slash('cancel-meeting', { name: 'Standup', apply_to: 'next', ...opts }, user), nowSec);

test('the option on /cancel-meeting: "The whole series" (default) or "Only the next meeting"', () => {
  const opt = COMMANDS.find((c) => c.name === 'cancel-meeting').options.find((o) => o.name === 'apply_to');
  assert.deepEqual(opt.choices.map((c) => [c.name, c.value]), [['The whole series', 'all'], ['Only the next meeting', 'next']]);
});

test('apply_to:next cancels only the next meeting: its reminder and start are gone, the series goes on from the one after', async () => {
  const t = setup();
  await create(t);
  const r = await skip(t);
  assert.match(r.data.content, new RegExp(`Cancelled only the next \\*\\*Standup\\*\\* \\(<t:${THU_9}:F>\\)\\. The series goes on: the next meeting is <t:${FRI_9}:F>`));
  const m = t.row();
  assert.deepEqual([m.status, m.start_at, m.regular_start_at, m.gcal_skip_start_at], ['active', FRI_9, null, null]);
  assert.deepEqual(t.pending(m.id), [['reminder', FRI_9 - 600], ['start', FRI_9]]);

  // nothing is posted on Thursday; Friday's meeting happens and the series rolls on to Saturday
  const before = t.discord.posts.length;
  await runDueJobs({ db: t.db, discord: t.discord, nowSec: THU_9 + 30 });
  assert.equal(t.discord.posts.length, before, 'nothing posted on Thursday');
  await runDueJobs({ db: t.db, discord: t.discord, nowSec: FRI_9 + 30 });
  assert.equal(t.discord.posts.length, before + 1, "Friday's start message");
  assert.equal(t.row().start_at, utc(2026, 11, 28, 9));
});

test('skipping twice skips two meetings; a weekdays series skips over the weekend; a next meeting moved on its own is the one skipped', async () => {
  const t = setup();
  await create(t);
  await skip(t);
  await skip(t);
  assert.equal(t.row().start_at, utc(2026, 11, 28, 9));

  const w = setup();
  await w.run(slash('new-meeting', { name: 'Standup', date: '2026-11-27', time: '09:00', timezone: 'UTC', repeat: 'weekdays' })); // Fri
  await skip(w);
  assert.equal(w.row().start_at, utc(2026, 11, 30, 9), 'Monday');

  const moved = setup();
  await create(moved);
  await moved.run(slash('update-meeting', { name: 'Standup', time: '11:00', apply_to: 'next' }));
  const r = await skip(moved);
  assert.match(r.data.content, new RegExp(`Cancelled only the next \\*\\*Standup\\*\\* \\(<t:${utc(2026, 11, 26, 11)}:F>\\)`), 'names the moved time');
  assert.deepEqual([moved.row().start_at, moved.row().regular_start_at], [FRI_9, null], 'back to the usual time on Friday');
});

test('without apply_to (or apply_to:all) the whole meeting is cancelled; a one-off meeting ignores apply_to:next', async () => {
  const t = setup();
  await create(t);
  assert.match((await t.run(slash('cancel-meeting', { name: 'Standup', apply_to: 'all' }))).data.content, /^Cancelled: \*\*Standup\*\*/);
  assert.equal(t.row().status, 'cancelled');

  const once = setup();
  await create(once, { repeat: 'none' });
  assert.match((await skip(once)).data.content, /^Cancelled: \*\*Standup\*\*/);
  assert.equal(once.row().status, 'cancelled');
});

test('only the creator or someone with Manage Server can skip a meeting', async () => {
  const t = setup();
  await create(t);
  assert.match((await skip(t, {}, NOW, 'u2')).data.content, /Only the person who created this meeting/);
  assert.equal(t.row().start_at, THU_9);
});

// ---------- Google Calendar ----------

async function synced({ created = 1, dirty = 0 } = {}) {
  const t = setup();
  await create(t);
  t.db.sql(`UPDATE meetings SET gcal_owner_id = 'u1', gcal_event_id = '${EVENT}', gcal_provider = 'oauth', gcal_created = ${created}, gcal_dirty = ${dirty} WHERE name = 'Standup'`);
  return t;
}

test('synced: the sync cancels that one Google occurrence (by its original start), and the series is not sent', async () => {
  const t = await synced();
  const r = await skip(t);
  assert.match(r.data.content, /Calendar: only that meeting will be cancelled in Google Calendar shortly/);
  assert.deepEqual([t.row().gcal_skip_start_at, t.row().gcal_dirty], [THU_9, 1]);

  const sent = [];
  const google = { call: async (who, p) => (sent.push(p), { ok: true, eventId: p.eventId, cancelled: true }), signIn: {} };
  const s = await runCalendarSync({ db: t.db, discord: t.discord, google, nowSec: NOW + 60 });
  assert.equal(s.skipped, 1);
  assert.deepEqual([sent[0].action, sent[0].eventId, sent[0].originalStartSec, sent[0].sendInvites], ['cancel_instance', EVENT, THU_9, true]);
  assert.equal(sent[0].title, undefined);
  assert.deepEqual([t.row().gcal_skip_start_at, t.row().gcal_dirty, t.row().gcal_error], [null, 0, null]);
});

test('synced: a skipped meeting that had been moved is found by its usual time, not the moved one', async () => {
  const t = await synced();
  await t.run(slash('update-meeting', { name: 'Standup', time: '11:00', apply_to: 'next' }));
  const google = { call: async (who, p) => ({ ok: true, eventId: p.eventId }), signIn: {} };
  await runCalendarSync({ db: t.db, discord: t.discord, google, nowSec: NOW + 60 }); // the move goes through
  await skip(t);
  assert.equal(t.row().gcal_skip_start_at, THU_9);
});

test('synced: changes wait for each other; an event not created yet just starts from the next meeting', async () => {
  const busy = await synced({ dirty: 1 });
  assert.match((await skip(busy)).data.content, /still being sent to Google Calendar/);
  assert.equal(busy.row().start_at, THU_9, 'nothing changed');

  const t = await synced();
  await skip(t);
  assert.match((await skip(t)).data.content, /still being sent to Google Calendar/, 'a second skip waits');
  assert.match((await t.run(slash('update-meeting', { name: 'Standup', location: 'Room 2' }))).data.content, /still being sent to Google Calendar/, 'a series change waits');

  const notYet = await synced({ created: 0 });
  const r = await skip(notYet);
  assert.match(r.data.content, /has not been created yet; it will start from the next meeting/);
  assert.deepEqual([notYet.row().gcal_skip_start_at, notYet.row().gcal_dirty], [null, 1]);
  const sent = [];
  const google = { call: async (who, p) => (sent.push(p), { ok: true, eventId: p.eventId, created: true }), signIn: {} };
  await runCalendarSync({ db: notYet.db, discord: notYet.discord, google, nowSec: NOW + 60 });
  assert.deepEqual([sent[0].action, sent[0].startSec], ['create', FRI_9]);
});

test('synced: a skip that fails for good is dropped, and the organiser is told to delete that occurrence (an old Code.gs is explained)', async () => {
  const t = await synced();
  t.db.sql("UPDATE meetings SET gcal_provider = NULL WHERE name = 'Standup'");
  t.db.sql("INSERT INTO calendar_accounts (user_id, script_url, account_email, connected_at) VALUES ('u1', 'https://script.google.com/macros/s/x/exec', 'pm@example.com', 1)");
  await skip(t);
  const bridge = { call: async () => ({ ok: false, retryable: false, error: 'unknown action' }) };
  await runCalendarSync({ db: t.db, discord: t.discord, bridge, nowSec: NOW + 60 });
  const m = t.row();
  assert.equal(m.gcal_skip_start_at, null, 'dropped, so a later change is not taken for it');
  assert.match(m.gcal_error, /older than "cancel only the next meeting"/);
  assert.equal(m.start_at, FRI_9, 'Discord keeps the skip');
});

test('Google sign-in route: the occurrence is found by its original start, then only its status is set to cancelled', async () => {
  const db = createTestDb();
  const encKey = randomBytes(32).toString('base64');
  await saveRefreshToken({ db, encKey, discordUserId: 'u1', teamId: 'g1', googleEmail: 'pm@example.com', refreshToken: 'r-token', nowSec: NOW });
  const google = createFakeGoogle();
  const client = createGoogleCalendarClient({ db, config: { clientId: 'cid', clientSecret: 'cs', encKey }, fetchImpl: google.fetchImpl, sleep: async () => {} });
  const p = { action: 'cancel_instance', eventId: EVENT, originalStartSec: THU_9, sendInvites: true };
  const inst = `${EVENT}_20261126T090000Z`;

  google.force({ body: { items: [{ id: inst, status: 'confirmed', originalStartTime: { dateTime: '2026-11-26T09:00:00Z' } }] } }, { body: { id: inst, status: 'cancelled' } });
  const r = await client.call({ ownerId: 'u1', teamId: 'g1', nowSec: NOW }, p);
  assert.deepEqual(r, { ok: true, eventId: EVENT, instanceId: inst, cancelled: true });
  const [list, patchCall] = google.calls;
  assert.equal(list.url.pathname, `/calendar/v3/calendars/primary/events/${EVENT}/instances`);
  assert.deepEqual(['originalStart', 'maxResults', 'showDeleted'].map((k) => list.url.searchParams.get(k)), ['2026-11-26T09:00:00Z', '1', 'true']);
  assert.equal(patchCall.method, 'PATCH');
  assert.equal(patchCall.url.pathname, `/calendar/v3/calendars/primary/events/${inst}`);
  assert.equal(patchCall.url.searchParams.get('sendUpdates'), 'all');
  assert.deepEqual(patchCall.body, { status: 'cancelled' });

  // already cancelled (a retry after a lost answer): fine, nothing patched
  let before = google.calls.length;
  google.force({ body: { items: [{ id: inst, status: 'cancelled', originalStartTime: { dateTime: '2026-11-26T09:00:00Z' } }] } });
  assert.equal((await client.call({ ownerId: 'u1', teamId: 'g1', nowSec: NOW }, p)).ok, true);
  assert.equal(google.calls.length, before + 1);

  // another occurrence (or none): nothing is patched
  for (const items of [[], [{ id: 'x', originalStartTime: { dateTime: '2026-11-27T09:00:00Z' } }]]) {
    before = google.calls.length;
    google.force({ body: { items } });
    const miss = await client.call({ ownerId: 'u1', teamId: 'g1', nowSec: NOW }, p);
    assert.deepEqual([miss.ok, miss.retryable], [false, false]);
    assert.match(miss.error, /not found in the series/);
    assert.equal(google.calls.length, before + 1, 'only the lookup, no patch');
  }
});

test('Code.gs knows the same skip, and migration 0024 adds only the one column', () => {
  const src = readFileSync(new URL('../Code.gs', import.meta.url), 'utf8');
  assert.match(src, /if \(req\.action === 'cancel_instance'\) return json_\(cancelInstance_\(calendarId, req\)\);/);
  assert.match(src, /Calendar\.Events\.patch\(\{ status: 'cancelled' \}, calendarId, inst\.id/);
  assert.doesNotThrow(() => new Function(src));
  const sql = readFileSync(new URL('../migrations/0024_skip_next.sql', import.meta.url), 'utf8').replace(/--.*$/gm, '').trim();
  assert.equal(sql, 'ALTER TABLE meetings ADD COLUMN gcal_skip_start_at INTEGER;');
});
