// The one Discord message that points to the summary: the meeting's title, its date, and the link to the full summary and Q&A on
// the Worker's web page. The summary itself is NOT in the message (the owner, 2026-11-30): it is read on the page.
//
// The link is a hyperlink, so only its short text shows, and the <...> around the address stops Discord from adding a preview card.
// Dates are Discord timestamps (<t:...>), so every reader sees them in their own time zone.
import { splitTitle, plainTitle } from '../src/share-page.js';

/** The link lines that end the message. `expiresAt` is a unix time in seconds (shown as a Discord date), or null. */
export function linkBlock(url, expiresAt = null) {
  const until = expiresAt ? ` until <t:${Math.trunc(expiresAt)}:D>` : '';
  return `🔗 [Full summary and Q&A](<${url}>)\nAnyone with the link can open and edit it${until}.`;
}

/**
 * The meeting's title: the summary's own first line (the model writes a short topic title there, and the web page shows the same
 * one), else "<voice channel> meeting", else "Meeting summary". Discord's bold/italic marks are removed so it can be bolded here.
 */
export function messageTitle(summary, meetingName = '') {
  const { title } = splitTitle(summary ?? '');
  const fromSummary = title ? plainTitle(title) : '';
  if (fromSummary) return fromSummary;
  const name = plainTitle(meetingName);
  return name ? `${name} meeting` : 'Meeting summary';
}

/**
 * The message: **title**, the date (with the start time) and the link. `note` (a short fixed sentence, such as why there is no
 * summary) goes between the date and the link. `startedAt` is anything `new Date()` takes (the recorder passes milliseconds).
 */
export function composeSummaryMessage({ summary, meetingName = '', startedAt, url, expiresAt = null, note = null }) {
  const lines = [`**${messageTitle(summary, meetingName)}**`];
  const sec = Math.trunc(new Date(startedAt).getTime() / 1000);
  if (Number.isFinite(sec) && sec > 0) lines.push(`📅 <t:${sec}:f>`);
  if (note) lines.push(note);
  return `${lines.join('\n')}\n${linkBlock(url, expiresAt)}`;
}
