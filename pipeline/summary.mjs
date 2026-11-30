// Meeting notes (summary + next steps) from a finished transcript.
// The whole meeting goes to the model in one request when it fits (Gemma 4 and gpt-oss on Cloudflare take 256k and 128k
// tokens, so in practice always). Only a model with a small limit (Groq's free tier) summarises in pieces and then combines
// the notes; splitting loses detail and lets side chat through, so it is the last resort. A provider can ask for two drafts
// that are then merged (drafts: 2), which evens out what a single run misses. The models are tried in order by runSummaryChain.
import { groqRequest, EngineError } from './groq.mjs';
import { chatLimiter } from './limiter.mjs';
import { dropMeetingDayDueDates, fixWeekdayDates } from './dates.mjs';
import { FALLBACK_SUFFIX, contextBlock, draftMergeSystem, wordLimit, mapSystem, mergeNotesSystem, reduceSystem, singleSystem } from './prompts.mjs';
import { parseTranscriptLines, verifySummary } from './verify.mjs';
import { estimateTokens as estimate } from '../src/neurons.js';

// Conservative: real text averages about 4 characters per token, we assume 3.5 so we never go over.
export const estimateTokens = estimate;

// Explicit output limits (B3): a part's notes, and the final notes. A reasoning model's thinking counts against these, so a
// provider for such a model sets a larger finalTokens (pipeline/providers.mjs).
export const CHUNK_OUTPUT_TOKENS = 1200;
export const FINAL_OUTPUT_TOKENS = 1500;
// Default size of one request (prompt + transcript, in estimated tokens) when the provider does not say: Groq's free tier.
export const DEFAULT_SINGLE_MAX_TOKENS = 5450;

/** Splits transcript text into pieces of at most maxTokens, always on line boundaries. */
export function chunkText(text, maxTokens = 4500) {
  const maxChars = Math.floor(maxTokens * 3.5);
  const chunks = [];
  let cur = '';
  const push = () => {
    if (cur) chunks.push(cur.trimEnd());
    cur = '';
  };
  for (const raw of String(text).split('\n')) {
    let line = raw;
    while (line.length > maxChars) {
      // one enormous line: cut it at the last space before the limit
      const cut = line.lastIndexOf(' ', maxChars) > 0 ? line.lastIndexOf(' ', maxChars) : maxChars;
      push();
      chunks.push(line.slice(0, cut));
      line = line.slice(cut).trimStart();
    }
    if (cur.length + line.length + 1 > maxChars) push();
    cur += line + '\n';
  }
  push();
  return chunks.filter((c) => c.trim());
}

/** Groq chat (the fallback summary model, and what scripts/transcribe.mjs uses). */
export class ChatClient {
  constructor({ apiKey, model = 'openai/gpt-oss-120b', limiter = chatLimiter(), maxTokens = 2000, reasoningEffort = '', ...rest } = {}) {
    if (!apiKey) throw new EngineError('auth', 'GROQ_API_KEY is missing');
    Object.assign(this, { apiKey, model, limiter, maxTokens, reasoningEffort, rest });
    this.requests = 0;
    this.name = 'groq-gpt-oss';
    this.label = 'GPT-OSS 120B on Groq';
    this.usage = { requests: 0, promptTokens: 0, completionTokens: 0, neurons: 0 }; // Groq spends no Cloudflare Neurons
  }

  async complete(system, user, { maxTokens } = {}) {
    this.requests++;
    const out = maxTokens ?? this.maxTokens;
    const tokens = estimateTokens(system) + estimateTokens(user) + out;
    const json = await groqRequest({
      path: '/chat/completions',
      apiKey: this.apiKey,
      limiter: this.limiter,
      request: { tokens },
      headers: { 'Content-Type': 'application/json' },
      buildBody: () =>
        JSON.stringify({
          model: this.model,
          temperature: 0.2,
          max_completion_tokens: out,
          ...(this.reasoningEffort ? { reasoning_effort: this.reasoningEffort } : {}),
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
        }),
      ...this.rest,
    });
    this.usage.requests++;
    this.usage.promptTokens += Number(json?.usage?.prompt_tokens) || 0;
    this.usage.completionTokens += Number(json?.usage?.completion_tokens) || 0;
    const text = json?.choices?.[0]?.message?.content;
    if (typeof text !== 'string' || !text.trim()) throw new EngineError('bad_request', 'the model returned an empty answer');
    return text.trim();
  }
}

/**
 * Splits the final answer into the summary part and the next-steps part (stored as actions_text). The heading is "Next steps"
 * (or "Action items" in notes written before 2026-11-23); the list ends at a blank line, the next bold heading or the end.
 */
export function splitSections(text) {
  const m = /\*\*(?:Next steps|Action items)\*\*[ \t]*\n([\s\S]*?)(?=\n[ \t]*\n|\n\*\*[^*\n]+\*\*|\s*$)/i.exec(text);
  return { summary: text.trim(), actions: m ? m[1].trim() : '' };
}

/**
 * transcriptBody: the transcript lines without the header. glossary: the team's correct spellings (every prompt lists them).
 * context: the meeting context block (prompts.mjs contextBlock). words: the notes' word limit (prompts.mjs wordLimit). systemSuffix: extra text appended to every prompt (Groq).
 * singleMaxTokens: the largest single request (prompt + transcript, estimated tokens); a longer meeting is split.
 * drafts: 2 writes two independent drafts and merges them (only for a single request). If the second draft or the merge
 * fails, the first draft is used, so a hiccup costs detail, not the summary.
 * Returns { ok: true, text, actions, requests, drafts } or { ok: false, reason }. Never throws for model problems:
 * a missing summary must not stop the transcript from being posted.
 */
export async function summarize({
  transcriptBody,
  chat,
  glossary = '',
  context = '',
  words = 450,
  systemSuffix = '',
  log = () => {},
  singleMaxTokens = DEFAULT_SINGLE_MAX_TOKENS,
  chunkTokens = 4500,
  drafts = 1,
  finalTokens = FINAL_OUTPUT_TOKENS,
  chunkOutputTokens = CHUNK_OUTPUT_TOKENS,
}) {
  const sys = (build) => build({ glossary, context, words }) + systemSuffix;
  const ask = (system, user, maxTokens) => chat.complete(system, user, { maxTokens });
  try {
    if (!String(transcriptBody).trim()) return { ok: false, reason: 'the transcript is empty' };
    let text;
    let used = 1;
    if (estimateTokens(transcriptBody) + estimateTokens(sys(singleSystem)) <= singleMaxTokens) {
      text = await ask(sys(singleSystem), transcriptBody, finalTokens);
      if (drafts >= 2) {
        try {
          log('summary: second draft');
          const second = await ask(sys(singleSystem), transcriptBody, finalTokens);
          log('summary: merging the two drafts');
          const both = [text, second].map((d, i) => `DRAFT ${i + 1}:\n${stripExampleNotes(d)}`).join('\n\n=====\n\n');
          text = await ask(sys(draftMergeSystem), both, finalTokens);
          used = 2;
        } catch (e) {
          log(`summary: the second draft or the merge failed (${e.kind || 'error'}); using the first draft`);
        }
      }
    } else {
      const parts = chunkText(transcriptBody, chunkTokens);
      let notes = [];
      for (let i = 0; i < parts.length; i++) {
        log(`summary: notes for part ${i + 1}/${parts.length}`);
        notes.push(await ask(sys(mapSystem), parts[i], chunkOutputTokens));
      }
      // If the notes are still too long for one request, merge them in groups first.
      while (estimateTokens(notes.join('\n\n')) + estimateTokens(sys(reduceSystem)) > singleMaxTokens && notes.length > 1) {
        const groups = chunkText(notes.join('\n\n---\n\n'), chunkTokens);
        if (groups.length >= notes.length) break; // cannot shrink further
        const merged = [];
        for (const g of groups) merged.push(await ask(sys(mergeNotesSystem), g, chunkOutputTokens));
        notes = merged;
      }
      log('summary: combining notes');
      text = await ask(sys(reduceSystem), notes.join('\n\n---\n\n'), finalTokens);
    }
    return { ok: true, text, actions: splitSections(text).actions, requests: chat.requests, drafts: used };
  } catch (e) {
    return { ok: false, reason: `${e.kind || 'error'}: ${e.message}`.slice(0, 200) };
  }
}

/** Removes "(Left out: ...)" lines, which belong to the prompt's examples; a model that copies one must not show it to the team. */
export function stripExampleNotes(text) {
  return String(text)
    .split('\n')
    .filter((line) => !/^\s*\(Left out:.*\)\s*$/i.test(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Removes every timestamp ([hh:mm:ss], [mm:ss], ranges) from the finished notes: the team reads them without timestamps.
 * The model still writes one on each next step, because the date guard and the transcript check (verify.mjs) need it to
 * find the line where the step was agreed, so this runs after those.
 */
export function stripTimestamps(text) {
  return String(text)
    .replace(/[ \t]*\(?\[\d{1,2}:\d\d(?::\d\d)?(?:\s*[-–]\s*\d{1,2}:\d\d(?::\d\d)?)?\]\)?/g, '')
    .replace(/[ \t]+$/gm, '');
}

/**
 * Removes next steps that only say someone will join or attend a meeting ("Nadia: join the follow-up meeting on Sunday"):
 * turning up is not a task, and the model keeps writing these despite the prompt. Booking, scheduling or arranging a
 * meeting stays. An emptied list becomes "None recorded". Returns { text, dropped }.
 */
export function dropAttendanceSteps(text) {
  const s = String(text);
  const at = s.search(/\*\*(?:Next steps|Action items)\*\*/i);
  if (at < 0) return { text: s, dropped: 0 };
  const ATTEND = /^(\s*[-*]\s+)[^:\n]{1,80}:\s+(?:join|attend|be (?:at|in|present (?:at|in))|participate in|take part in)\b[^\n]*?\b(?:meeting|call|stand-?ups?|session|sync|check-?in)\b/i;
  // "All: next meeting on Tuesday at 11:00": a step that only states when the next meeting is
  // (or "Unassigned: meeting, Tuesday 1 December at 11:00")
  const NEXT_MEETING = /^\s*[-*]\s+[^:\n]{1,80}:\s+(?:(?:the\s+)?next\s+(?:team\s+)?(?:meeting|call|stand-?up|session|sync|check-?in)\b|(?:team\s+)?(?:meeting|call|stand-?up)(?:,|\s+(?:on|at)\b))/i;
  const lines = s.slice(at).split('\n');
  const kept = lines.filter((l) => !ATTEND.test(l) && !NEXT_MEETING.test(l));
  const dropped = lines.length - kept.length;
  if (dropped && !kept.slice(1).some((l) => /^\s*[-*]\s+/.test(l))) kept.splice(1, 0, '- None recorded');
  return { text: s.slice(0, at) + kept.join('\n'), dropped };
}

// Words that say nothing about WHICH task a next step is: dates, filler, and the owner-side verbs of a follow-up.
const STEP_FILLER = new Set(
  'a an the to with on by of for and or up at as is be in it its this that their his her them him tomorrow today tonight monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september october november december again also as well'.split(' '),
);
const stepWords = (task) => new Set((task.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => !STEP_FILLER.has(w) && !/^\d+(st|nd|rd|th)?$/.test(w)));

/**
 * Joins next steps that are the same task taken on by several people: lines with the same timestamp whose task words
 * (dates and filler left out) are the same or one set contains the other, such as "Sam: follow up with Raj [00:08:52]"
 * and "Priya: follow up with Raj on 28 November [00:08:52]" -> "Sam, Priya: follow up with Raj on 28 November
 * [00:08:52]". The longer wording is kept. Returns { text, merged }. Only the "Next steps" list is touched.
 */
export function mergeDuplicateSteps(text) {
  const s = String(text);
  const at = s.search(/\*\*(?:Next steps|Action items)\*\*/i);
  if (at < 0) return { text: s, merged: 0 };
  const STEP = /^(\s*[-*]\s+)([^:\n]{1,80}?):\s+(.*?)\s*(\[\d\d:\d\d:\d\d\])\s*$/;
  const out = [];
  let merged = 0;
  for (const line of s.slice(at).split('\n')) {
    const m = STEP.exec(line);
    if (!m) {
      out.push(line);
      continue;
    }
    const [, lead, owner, task, ts] = m;
    const words = stepWords(task);
    const twin = out.find((o) => {
      if (typeof o !== 'object' || o.ts !== ts || !words.size || !o.words.size) return false;
      const [small, big] = words.size <= o.words.size ? [words, o.words] : [o.words, words];
      return [...small].every((w) => big.has(w));
    });
    if (!twin) {
      out.push({ lead, owners: [owner.trim()], task, ts, words });
      continue;
    }
    merged++;
    if (!twin.owners.includes(owner.trim())) twin.owners.push(owner.trim());
    twin.owners = twin.owners.length > 1 ? twin.owners.filter((o) => o.toLowerCase() !== 'unassigned') : twin.owners;
    if (task.length > twin.task.length) [twin.task, twin.words] = [task, words];
  }
  const steps = out.map((o) => (typeof o === 'object' ? `${o.lead}${o.owners.join(', ')}: ${o.task} ${o.ts}` : o));
  return { text: s.slice(0, at) + steps.join('\n'), merged };
}

const sumUsage = (providers) =>
  providers.reduce(
    (t, p) => ({
      requests: t.requests + (p.chat.usage?.requests ?? 0),
      promptTokens: t.promptTokens + (p.chat.usage?.promptTokens ?? 0),
      completionTokens: t.completionTokens + (p.chat.usage?.completionTokens ?? 0),
      neurons: t.neurons + (p.chat.usage?.neurons ?? 0),
    }),
    { requests: 0, promptTokens: 0, completionTokens: 0, neurons: 0 },
  );

/**
 * Tries each provider in order until one writes the summary: [{ name, label, chat, systemSuffix?, options? }], where options
 * are summarize()'s per-model settings (singleMaxTokens, drafts, finalTokens, ...).
 * meeting: { name, startedAt, lengthSec, speakers } for the prompt's context; startedAt also anchors the date check, which
 * corrects a "weekday + date" pair that disagree (dates.mjs).
 * A provider that fails part-way (a 429, a 5xx, a timeout, an empty answer) is abandoned and the next one starts over
 * from the beginning. The finished summary is checked against the transcript (unmatched items are marked "(unverified)",
 * never deleted) and ends with a footer naming the model that wrote it.
 * Never throws. Logs counts and model names only, never transcript text.
 */
export async function runSummaryChain({ transcriptBody, glossary = '', meeting = {}, providers, log = () => {} }) {
  const attempts = [];
  const context = contextBlock(meeting);
  const words = wordLimit(meeting?.lengthSec);
  for (const p of providers) {
    log(`summary: trying ${p.name}`);
    const r = await summarize({ transcriptBody, chat: p.chat, glossary, context, words, systemSuffix: p.systemSuffix ?? '', log, ...(p.options ?? {}) });
    attempts.push({ provider: p.name, ok: r.ok, reason: r.ok ? undefined : r.reason });
    if (!r.ok) {
      log(`summary: ${p.name} failed (${r.reason})`);
      continue;
    }
    const dated = fixWeekdayDates(stripExampleNotes(r.text), meeting?.startedAt, meeting?.timezone);
    if (dated.fixed) log(`summary: corrected ${dated.fixed} date(s) whose weekday and day did not match`);
    const sameDay = dropMeetingDayDueDates(dated.text, meeting?.startedAt, meeting?.timezone, parseTranscriptLines(transcriptBody));
    if (sameDay.dropped) log(`summary: removed ${sameDay.dropped} due date(s) on the meeting's own day that nobody said`);
    const attending = dropAttendanceSteps(sameDay.text);
    if (attending.dropped) log(`summary: removed ${attending.dropped} next step(s) that were only joining a meeting`);
    const joined = mergeDuplicateSteps(attending.text);
    if (joined.merged) log(`summary: joined ${joined.merged} next step(s) that repeated a task for another owner`);
    const checked = verifySummary({ summaryText: joined.text, transcriptBody });
    if (checked.flagged) log(`summary: ${checked.flagged} of ${checked.checked} next steps could not be matched to the transcript (marked unverified)`);
    const text = `${stripTimestamps(checked.text).trimEnd()}\n\nSummary written by ${p.label}.`;
    return {
      ok: true,
      text,
      actions: splitSections(text).actions,
      requests: r.requests,
      drafts: r.drafts,
      datesFixed: dated.fixed,
      provider: p.name,
      label: p.label,
      fellBack: attempts.length > 1,
      checked: checked.checked,
      flagged: checked.flagged,
      attempts,
      usage: sumUsage(providers),
    };
  }
  return { ok: false, reason: attempts.at(-1)?.reason ?? 'no summary model is configured', attempts, usage: sumUsage(providers) };
}

export { FALLBACK_SUFFIX };

/** Splits long text into messages under Discord's 2,000-character limit, on line boundaries. */
export function splitMessage(text, max = 1900) {
  const out = [];
  let cur = '';
  for (const raw of String(text).split('\n')) {
    let line = raw;
    while (line.length > max) {
      // a single line longer than the limit used to be cut off and lost; now it is split
      if (cur) out.push(cur);
      cur = '';
      out.push(line.slice(0, max));
      line = line.slice(max);
    }
    if (cur && cur.length + line.length + 1 > max) {
      out.push(cur);
      cur = '';
    }
    cur += (cur ? '\n' : '') + line;
  }
  if (cur) out.push(cur);
  return out;
}
