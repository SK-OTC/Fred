// How a meeting repeats: 'none', 'daily', 'weekdays' (Monday to Friday) or 'weekly', always at the same local (wall-clock) time in
// the meeting's time zone, so a 9:00 meeting stays at 9:00 across daylight-saving changes. Daily and weekdays were added on
// 2026-11-29 (migration 0022). One place for the rules: the next occurrence, the Google Calendar recurrence rule, and the words.
import { addDaysLocal, addMonthsLocal, bridgeTimeZone, localParts, zonedToUtc } from './time.js';

export const REPEATS = ['none', 'daily', 'weekdays', 'weekly'];

/**
 * How long a series runs (`repeat_for`, 2026-12-03): at most a year, 1 month when not chosen. The end is counted from the series'
 * first meeting in its own time zone, and no meeting starts at or after it (meetings.repeat_until). A meeting made before this
 * change has no end (repeat_until NULL) until someone sets repeat_for on it.
 */
export const REPEAT_FOR = {
  '2w': { days: 14, label: '2 weeks' },
  '1m': { months: 1, label: '1 month' },
  '2m': { months: 2, label: '2 months' },
  '3m': { months: 3, label: '3 months' },
  '6m': { months: 6, label: '6 months' },
  '1y': { months: 12, label: '1 year' },
};
export const DEFAULT_REPEAT_FOR = '1m';
export const repeatForLabel = (value) => REPEAT_FOR[value]?.label ?? null;

/** The end (unix seconds, exclusive) of a series whose first meeting is at `startSec`, or null for an unknown length. */
export function seriesEnd(startSec, repeatFor, tz) {
  const len = REPEAT_FOR[repeatFor];
  if (!len) return null;
  const ms = len.days ? addDaysLocal(startSec * 1000, tz, len.days) : addMonthsLocal(startSec * 1000, tz, len.months);
  return Math.floor(ms / 1000);
}

const hasEnd = (untilSec) => Number.isFinite(untilSec) && untilSec > 0;

const DAY_SEC = 86_400;
const STEP_DAYS = { daily: 1, weekdays: 1, weekly: 7 };

/** 0 = Sunday ... 6 = Saturday, on the zone's own calendar. */
export function localWeekday(sec, tz) {
  const p = localParts(sec * 1000, tz);
  return new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay();
}

/** True when the instant falls on a Saturday or Sunday in the zone. */
export const isWeekendLocal = (sec, tz) => {
  const d = localWeekday(sec, tz);
  return d === 0 || d === 6;
};

/**
 * The first occurrence strictly after `afterSec` of a series whose occurrence `fromSec` is known, or null for 'none' (or anything
 * unknown). Each candidate is counted in whole days from `fromSec`, never from the previous candidate, so a time skipped by a
 * daylight-saving gap (02:30 on the night clocks go forward) does not shift the rest of the series. 'weekdays' skips Saturdays and
 * Sundays in the meeting's zone.
 */
export function nextOccurrence(fromSec, repeat, tz, afterSec) {
  const step = STEP_DAYS[repeat];
  if (!step) return null;
  // Start near the answer: a series that fell behind (the bot was down) does not walk through every missed day.
  let k = Math.max(1, Math.floor((afterSec - fromSec) / (step * DAY_SEC)));
  for (let i = 0; i < 20; i++, k++) {
    const next = Math.floor(addDaysLocal(fromSec * 1000, tz, k * step) / 1000);
    if (next <= afterSec) continue;
    if (repeat === 'weekdays' && isWeekendLocal(next, tz)) continue;
    return next;
  }
  return null; // not reached: within 20 steps there is always a later weekday
}

/**
 * Moves `sec` by the same wall-clock change (days and time of day, in `tz`) as from `fromSec` to `toSec`. Used to move a series'
 * end along with the series: the meetings move by local days, so the end must too, or a move across a daylight-saving change
 * would put the end an hour off a meeting time and let one meeting more (or fewer) in.
 */
export function shiftLikeLocal(sec, tz, fromSec, toSec) {
  const wall = (p) => Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi);
  const delta = wall(localParts(toSec * 1000, tz)) - wall(localParts(fromSec * 1000, tz));
  const end = localParts(sec * 1000, tz);
  const w = new Date(wall(end) + delta);
  const r = zonedToUtc({ y: w.getUTCFullYear(), m: w.getUTCMonth() + 1, d: w.getUTCDate(), h: w.getUTCHours(), mi: w.getUTCMinutes() }, tz);
  return Math.floor((r.ok ? r.ms : r.shiftedMs) / 1000);
}

/** nextOccurrence, but null once the series has ended (no meeting starts at or after `untilSec`; none = no end). */
export function nextInSeries(fromSec, repeat, tz, afterSec, untilSec) {
  const next = nextOccurrence(fromSec, repeat, tz, afterSec);
  return next !== null && hasEnd(untilSec) && next >= untilSec ? null : next;
}

/**
 * The last meeting of a series that ends at `untilSec`, counted from its occurrence `fromSec`; `fromSec` itself when no later one
 * fits, null when the series has no end. Repeats are at most 7 days (and an hour of daylight saving) apart, so the search starts 8
 * days before the end and takes a few steps, never one per day of the series.
 */
export function lastOccurrence(fromSec, repeat, tz, untilSec) {
  if (!hasEnd(untilSec)) return null;
  let last = fromSec;
  let next = nextOccurrence(fromSec, repeat, tz, Math.max(fromSec, untilSec - 8 * DAY_SEC));
  for (let i = 0; next !== null && next < untilSec && i < 20; i++) {
    last = next;
    next = nextOccurrence(fromSec, repeat, tz, next);
  }
  return last;
}

/**
 * The end of a series as Google's recurrence rule writes it: UNTIL in UTC (the form in Google's recurring events guide,
 * UNTIL=20110701T170000Z), one second before the end. Meetings start on whole minutes, so that second is never a meeting, and
 * the last meeting is the same whether UNTIL itself counts as inside the series or not.
 */
export function untilStamp(untilSec) {
  if (!hasEnd(untilSec)) return null;
  return new Date((untilSec - 1) * 1000).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

const BYDAY = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

/**
 * The Google Calendar recurrence rule (RFC 5545) for a meeting, or null when it does not repeat. Google applies BYDAY in the
 * event's own time zone. That is the meeting's zone, except for a fixed offset such as "+03:00", which is sent to Google as "UTC"
 * (bridgeTimeZone): then Monday to Friday are moved to the UTC days they fall on (a 20:00 meeting at -05:00 is 01:00 UTC the next
 * day, so its weekdays are TU-SA in UTC).
 */
export function rruleFor(repeat, startSec, tz) {
  if (repeat === 'daily') return 'RRULE:FREQ=DAILY';
  if (repeat === 'weekly') return 'RRULE:FREQ=WEEKLY';
  if (repeat !== 'weekdays') return null;
  let shift = 0;
  if (bridgeTimeZone(tz) === 'UTC' && tz !== 'UTC' && Number.isFinite(startSec)) {
    shift = (new Date(startSec * 1000).getUTCDay() - localWeekday(startSec, tz) + 7) % 7;
    if (shift === 6) shift = -1;
  }
  const days = [1, 2, 3, 4, 5].map((d) => BYDAY[(d + shift + 7) % 7]);
  return `RRULE:FREQ=WEEKLY;BYDAY=${days.join(',')}`;
}

/** rruleFor with the series' end added (;UNTIL=...), for a meeting that has one. */
export function rruleWithEnd(repeat, startSec, tz, untilSec) {
  const rule = rruleFor(repeat, startSec, tz);
  const until = untilStamp(untilSec);
  return rule && until ? `${rule};UNTIL=${until}` : rule;
}

/** The repeat in a few words, for replies and lists; '' for a one-off meeting. */
export function repeatLabel(repeat) {
  if (repeat === 'daily') return 'daily';
  if (repeat === 'weekdays') return 'weekdays (Mon-Fri)';
  if (repeat === 'weekly') return 'weekly';
  return '';
}

export const WEEKEND_START =
  'A meeting that repeats on weekdays must start on a weekday (Monday to Friday, in its time zone). Pick a weekday `date`, or another `repeat`.';
