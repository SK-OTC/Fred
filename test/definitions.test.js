import test from 'node:test';
import assert from 'node:assert/strict';
import { COMMANDS } from '../src/definitions.js';
import { helpText } from '../src/help.js';

// Discord rejects the whole registration if any of these structural rules is broken, and the
// registration script is the one step that cannot be exercised without a real Discord app.
function checkOptions(options, where) {
  assert.ok(options.length <= 25, `${where}: at most 25 options`);
  let seenOptional = false;
  const names = new Set();
  for (const o of options) {
    assert.match(o.name, /^[-_\p{L}\p{N}]{1,32}$/u, `${where}: option name "${o.name}"`);
    assert.equal(o.name, o.name.toLowerCase(), `${where}: option names are lowercase`);
    assert.ok(o.description && o.description.length <= 100, `${where}.${o.name}: description 1-100 chars`);
    assert.ok(!names.has(o.name), `${where}: duplicate option ${o.name}`);
    names.add(o.name);
    if (o.required) assert.equal(seenOptional, false, `${where}.${o.name}: required options must come first`);
    else seenOptional = true;
    if (o.choices) {
      assert.ok(o.choices.length <= 25);
      assert.ok(!o.autocomplete, `${where}.${o.name}: choices and autocomplete are mutually exclusive`);
    }
    if (o.options) checkOptions(o.options, `${where}.${o.name}`);
  }
}

const byName = (name) => COMMANDS.find((c) => c.name === name);
const optionNames = (name) => (byName(name).options ?? []).map((o) => o.name);

test('command definitions satisfy Discord registration rules', () => {
  assert.deepEqual(COMMANDS.map((c) => c.name), [
    'new-meeting', 'update-meeting', 'cancel-meeting', 'upcoming-meetings',
    'add-update-preset', 'meeting-presets', 'delete-preset',
    'add-team', 'remove-team-member', 'show-teams',
    'calendar', 'recording', 'start-recording', 'stop-recording', 'set-timezone', 'help',
  ]);
  const seen = new Set();
  for (const c of COMMANDS) {
    assert.match(c.name, /^[-_\p{L}\p{N}]{1,32}$/u, `command name "${c.name}"`);
    assert.equal(c.name, c.name.toLowerCase());
    assert.ok(!seen.has(c.name), `duplicate command ${c.name}`);
    seen.add(c.name);
    assert.ok(c.description.length >= 1 && c.description.length <= 100, `${c.name}: description 1-100 chars`);
    checkOptions(c.options ?? [], c.name);
  }
  assert.ok(COMMANDS.length <= 100);
  // the old grouped commands are gone
  assert.equal(byName('meeting-time'), undefined);
  assert.equal(byName('guests'), undefined);
  for (const gone of ['delete-team', 'setup-recording', 'recording-settings', 'remove-recording-setup', 'transcript-settings']) {
    assert.equal(byName(gone), undefined, `${gone} was folded into another command`);
  }
});

test('only /recording has subcommands', () => {
  for (const c of COMMANDS) {
    const hasSubs = (c.options ?? []).some((o) => o.type === 1);
    assert.equal(hasSubs, c.name === 'recording', c.name);
  }
  assert.deepEqual(optionNames('recording'), ['setup', 'list', 'delete'], 'no voice-channel: Discord permissions decide which channels the bot can join');
  const sub = (n) => byName('recording').options.find((o) => o.name === n);
  const setup = sub('setup');
  assert.deepEqual(setup.options.map((o) => o.name), ['name', 'private_channel', 'summary_channel', 'clear', 'post', 'glossary', 'language', 'timezone'], 'no save (always on), audio (never posted) or link_channel');
  for (const n of ['private_channel', 'summary_channel']) assert.deepEqual(setup.options.find((o) => o.name === n).channel_types, [0, 5], n);
  assert.equal(setup.options.find((o) => o.name === 'post').type, 5);
  for (const [n, max] of [['glossary', 500], ['language', 3]]) {
    const o = setup.options.find((x) => x.name === n);
    assert.equal(o.type, 3, n);
    assert.equal(o.max_length, max, n);
    assert.match(o.description, /^Default only, whole server/, n);
  }
  assert.deepEqual(setup.options.find((o) => o.name === 'clear').choices.map((c) => c.value), ['private_channel', 'summary_channel', 'all', 'glossary', 'timezone']);
  assert.deepEqual(sub('list').options ?? [], []);
  const del = sub('delete');
  assert.deepEqual(del.options.map((o) => [o.name, !!o.required]), [['name', true]], 'delete only deletes a recording setup now');
});

test('recording_setup is on /new-meeting, /update-meeting and /add-update-preset, as an autocompleted name', () => {
  for (const c of ['new-meeting', 'update-meeting', 'add-update-preset']) {
    const o = byName(c).options.find((x) => x.name === 'recording_setup');
    assert.ok(o, c);
    assert.equal(o.type, 3);
    assert.equal(o.autocomplete, true);
    assert.ok(!o.required);
  }
});

test('every option the handlers read exists in the definitions', () => {
  for (const n of ['name', 'date', 'time', 'channel', 'location', 'reminder', 'timezone', 'repeat', 'ping', 'ping_4', 'duration', 'team', 'calendar']) {
    assert.ok(optionNames('new-meeting').includes(n), `new-meeting.${n}`);
  }
  for (const n of ['name', 'new_name', 'date', 'time', 'channel', 'location', 'reminder', 'timezone', 'repeat', 'ping', 'duration', 'team', 'calendar']) {
    assert.ok(optionNames('update-meeting').includes(n), `update-meeting.${n}`);
  }
  for (const n of ['name', 'time', 'channel', 'location', 'reminder', 'timezone', 'repeat', 'ping', 'duration', 'team', 'calendar']) {
    assert.ok(optionNames('add-update-preset').includes(n), `add-update-preset.${n}`);
  }
  assert.deepEqual(optionNames('cancel-meeting'), ['name', 'apply_to']);
  assert.deepEqual(optionNames('delete-preset'), ['name']);
  assert.deepEqual(optionNames('add-team'), ['team', 'emails']);
  assert.deepEqual(optionNames('remove-team-member'), ['team', 'emails', 'all']);
  assert.deepEqual(optionNames('show-teams'), ['team']);
  assert.deepEqual(optionNames('calendar'), ['url']);
});

test('meeting options: no reuse, ping_5 or meet; calendar is one choice; location suggests voice channels', () => {
  for (const c of ['new-meeting', 'update-meeting', 'add-update-preset']) {
    const names = optionNames(c);
    for (const gone of ['reuse', 'ping_5', 'meet']) assert.ok(!names.includes(gone), `${c}.${gone}`);
    assert.deepEqual(names.filter((n) => n.startsWith('ping')), ['ping', 'ping_2', 'ping_3', 'ping_4'], c);
    const cal = byName(c).options.find((o) => o.name === 'calendar');
    assert.equal(cal.type, 3, `${c}.calendar is a choice`);
    assert.deepEqual(cal.choices.map((x) => x.value), ['meet', 'no_meet', 'off'], c);
    const loc = byName(c).options.find((o) => o.name === 'location');
    assert.equal(loc.autocomplete, true, `${c}.location`);
    assert.equal(loc.max_length, 200, `${c}.location still takes any text`);
  }
  assert.equal(optionNames('new-meeting').length, 17);
});

test('recording commands: optional voice-channel picker (voice channels only), stop has force', () => {
  assert.deepEqual(optionNames('start-recording'), ['channel']);
  assert.deepEqual(optionNames('stop-recording'), ['channel', 'force']);
  for (const name of ['start-recording', 'stop-recording']) {
    const ch = byName(name).options.find((o) => o.name === 'channel');
    assert.equal(ch.type, 7);
    assert.deepEqual(ch.channel_types, [2]);
    assert.ok(!ch.required);
    assert.deepEqual(byName(name).contexts, [0]);
  }
});

test('new-meeting: only name and date are required, so a saved time can be reused; name autocompletes', () => {
  const create = byName('new-meeting').options;
  assert.deepEqual(create.filter((o) => o.required).map((o) => o.name), ['name', 'date']);
  assert.equal(create.find((o) => o.name === 'name').autocomplete, true);
});

test('/help lists every command and fits in one Discord message', () => {
  assert.deepEqual(byName('help').options ?? [], []);
  const everyone = helpText();
  const admin = helpText({ admin: true });
  for (const text of [everyone, admin]) assert.ok(text.length <= 2000, `help is ${text.length} characters`);
  for (const c of COMMANDS) {
    if (c.name === 'help' || c.name === 'recording') continue;
    assert.match(everyone, new RegExp('`/' + c.name + '`'), c.name);
  }
  // /recording is admin-only, so only admins see it in /help
  for (const sub of byName('recording').options) assert.match(admin, new RegExp('`/recording ' + sub.name + '`'), sub.name);
  assert.doesNotMatch(everyone, /\/recording /);
});
