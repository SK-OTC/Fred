// How a meeting repeats: 'none', 'daily', 'weekdays' (Monday to Friday) or 'weekly', always at the same local (wall-clock) time in
// the meeting's time zone, so a 9:00 meeting stays at 9:00 across daylight-saving changes. Daily and weekdays were added on
// 2026-11-29 (migration 0022). One place for the rules: the next occurrence, the Google Calendar recurrence rule, and the words.
import { addDaysLocal, bridgeTimeZone, localParts } from './time.js';

export const REPEATS = ['none', 'daily', 'weekdays', 'weekly'];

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

/** The repeat in a few words, for replies and lists; '' for a one-off meeting. */
export function repeatLabel(repeat) {
  if (repeat === 'daily') return 'daily';
  if (repeat === 'weekdays') return 'weekdays (Mon-Fri)';
  if (repeat === 'weekly') return 'weekly';
  return '';
}

export const WEEKEND_START =
  'A meeting that repeats on weekdays must start on a weekday (Monday to Friday, in its time zone). Pick a weekday `date`, or another `repeat`.';
