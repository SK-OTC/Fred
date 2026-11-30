import test from 'node:test';
import assert from 'node:assert/strict';
import { composeSummaryMessage, linkBlock, messageTitle } from '../pipeline/summary-message.mjs';

const URL_ = `https://worker.example/t/${'A'.repeat(43)}`;
const EXP = 1_800_000_000;
const STARTED = Date.UTC(2026, 10, 23, 15, 0, 0);
const SUMMARY = 'Export settings and speed per segment\n\n**Export settings**\n- We keep the old presets\n\n**Next steps**\n- Maya: ship it [00:12:00]';

test('the message is the title, the date and the link: the summary itself is not in it', () => {
  const m = composeSummaryMessage({ summary: SUMMARY, meetingName: 'Sales call', startedAt: STARTED, url: URL_, expiresAt: EXP });
  assert.equal(
    m,
    '**Export settings and speed per segment**\n' +
      `📅 <t:${STARTED / 1000}:f>\n` +
      `🔗 [Full summary and Q&A](<${URL_}>)\n` +
      `Anyone with the link can open and edit it until <t:${EXP}:D>.`,
  );
  assert.ok(!m.includes('presets') && !m.includes('Next steps') && !m.includes('Maya'));
  assert.ok(m.includes(`<${URL_}>`), 'the link is wrapped in <...> so Discord shows no preview card');
});

test('the title is the summary\'s own first line, with Discord marks removed; else the voice channel\'s name; else a plain fallback', () => {
  assert.equal(messageTitle('**Budget** *review*\n\n**Budget**\n- a'), 'Budget review');
  // older summaries start with a heading (no title line), a failed summary is empty
  assert.equal(messageTitle('**Summary**\n- a', 'Sales call'), 'Sales call meeting');
  assert.equal(messageTitle('', 'Sales call'), 'Sales call meeting');
  assert.equal(messageTitle('', ''), 'Meeting summary');
  assert.equal(messageTitle(null), 'Meeting summary');
});

test('a note (why there is no summary) goes between the date and the link', () => {
  const m = composeSummaryMessage({ summary: '', meetingName: 'Lounge', startedAt: STARTED, url: URL_, note: 'Summary unavailable (the model timed out).' });
  assert.deepEqual(m.split('\n').slice(0, 3), ['**Lounge meeting**', `📅 <t:${STARTED / 1000}:f>`, 'Summary unavailable (the model timed out).']);
  assert.ok(m.endsWith(linkBlock(URL_)));
});

test('no expiry: the link line has no date; no usable start time: no date line', () => {
  assert.ok(!linkBlock(URL_).includes('<t:'));
  const m = composeSummaryMessage({ summary: SUMMARY, startedAt: undefined, url: URL_ });
  assert.ok(!m.includes('📅'));
  assert.ok(m.startsWith('**Export settings and speed per segment**\n🔗'));
});

test('the message stays far under Discord\'s 2000-character limit even with the longest title', () => {
  const longTitle = 'x'.repeat(150); // MAX_TITLE_CHARS in src/share-page.js
  const m = composeSummaryMessage({ summary: `${longTitle}\n\n**A**\n- b`, startedAt: STARTED, url: URL_, expiresAt: EXP, note: 'Summary unavailable (something).' });
  assert.ok(m.length < 500, `message is ${m.length}`);
});
