// Reminder scheduler. runDueJobs() is called by the cron trigger once a minute.
//
// Delivery guarantees (by design):
//  - At-least-once: a job claimed by a worker that dies is re-claimed after its lease expires,
//    so a crash can cause a duplicate message but never a silently missed one.
//  - Stale jobs are skipped: if a reminder is more than GRACE_SEC late (bot/cron outage),
//    it is marked 'skipped' instead of sending a misleading "starts in 5 minutes" message.
//  - Retries with backoff for network errors / 5xx / rate limits; permanent errors
//    (missing channel or permissions) fail immediately and show up in /upcoming-meetings.
import { nextInSeries } from './repeat.js';
import {
  claimDueJobs,
  finishJob,
  getMeeting,
  pruneOld,
  replaceJobs,
  retryJobLater,
  updateMeeting,
  RECORD_LEAD_SEC,
} from './store.js';
import { allowedMentionsFor, recordingStatusLine, reminderText, startText } from './messages.js';
import { autoRecord } from './auto-record.js';
import { parseChannelLink } from './voice-link.js';

export const GRACE_SEC = 600; // don't send a job that is more than 10 minutes late
export const MAX_ATTEMPTS = 4;
// Kept small so one invocation stays well under per-invocation query/subrequest limits on the
// Workers Free plan; anything left over is picked up by the next minute's run.
export const BATCH_SIZE = 5;

export const backoffSec = (attempts) => Math.min(60 * 2 ** (attempts - 1), 900);

/** A job only counts if the meeting still has exactly the time it was scheduled for. */
function isCurrent(job, meeting) {
  const expected =
    job.kind === 'reminder'
      ? meeting.start_at - meeting.reminder_minutes * 60
      : job.kind === 'record'
        ? meeting.start_at - RECORD_LEAD_SEC
        : meeting.start_at;
  return expected === job.fire_at;
}

/** After a meeting's start job finishes (any outcome), roll it forward to its next occurrence (src/repeat.js) or mark it done. */
// A next meeting moved on its own (/update-meeting apply_to:next) is counted from the series' time it replaced (regular_start_at),
// so the series goes on at its usual time and the move is forgotten. A series that has reached its end (repeat_until) is done.
async function afterStart(db, meeting, nowSec) {
  const next = nextInSeries(meeting.regular_start_at ?? meeting.start_at, meeting.repeat, meeting.timezone, nowSec, meeting.repeat_until);
  if (next === null) {
    await updateMeeting(db, meeting.id, { status: 'done' }, nowSec);
    return;
  }
  await updateMeeting(db, meeting.id, { start_at: next, regular_start_at: null, gcal_instance_move: 0 }, nowSec);
  await replaceJobs(db, { ...meeting, start_at: next }, nowSec);
}

async function processJob({ db, discord, nowSec, recorder = null }, job, summary) {
  const finish = async (status, error = null, { advance = false, meeting = null } = {}) => {
    await finishJob(db, job.id, status, error);
    summary[status] = (summary[status] ?? 0) + 1;
    if (advance && job.kind === 'start' && meeting) await afterStart(db, meeting, nowSec);
  };

  const meeting = await getMeeting(db, job.meeting_id);
  if (!meeting || meeting.status !== 'active') return finish('skipped', 'meeting cancelled or removed');
  if (!isCurrent(job, meeting)) return finish('skipped', 'meeting was rescheduled');
  if (nowSec - job.fire_at > GRACE_SEC) {
    const lateBy = `${Math.round((nowSec - job.fire_at) / 60)} min overdue`;
    // If earlier attempts already failed, keep that real error visible (in /upcoming-meetings)
    // and report the job as failed, not as a harmless skip.
    if (job.last_error) {
      return finish('failed', `${job.last_error} (gave up retrying: ${lateBy})`, { advance: true, meeting });
    }
    return finish('skipped', `too late to send (${lateBy})`, { advance: true, meeting });
  }

  // RECORD_LEAD_SEC before the start, start the recorder so it is in the call when the meeting begins. Nothing is posted: the
  // start message reports the recording (autoRecord finds this session for the same occurrence and says it has started). If the
  // recorder could not start now (say another recording in the server has not ended yet), the start job simply tries again, so
  // this job never retries and never fails.
  if (job.kind === 'record') {
    try {
      const r = await autoRecord({ db, discord, recorder, meeting, fireAt: meeting.start_at, nowSec });
      console.log(`early record meeting ${meeting.id}: ${r.started ? 'started' : `not started (${r.reason})`}`);
      return finish(r.started || r.code === 'already' ? 'sent' : 'skipped', r.started ? null : r.reason);
    } catch (e) {
      console.error(`early record meeting ${meeting.id} failed unexpectedly: ${String(e?.name ?? 'Error')}`);
      return finish('skipped', 'something went wrong while starting the recorder');
    }
  }

  // At the start time, record the meeting if its location is a link to a usable Discord voice channel. This never decides the job's
  // outcome: the start message below is posted either way, and an error here is only logged (reason phrases, never the location).
  // The outcome IS shown: one fixed line under the start message (recording, or why not, and any fallback to the Default setup).
  // A retried start job finds the session it already made, so it says "already started" instead of recording twice.
  // A job that is only a little late still records (the lateness check above is the limit, 10 minutes).
  let recordingLine = null;
  if (job.kind === 'start') {
    try {
      const r = await autoRecord({ db, discord, recorder, meeting, fireAt: job.fire_at, nowSec, firstReport: job.attempts === 1 });
      console.log(`auto-record meeting ${meeting.id}: ${r.started ? `started${r.fallback ? ' (named setup missing: Default used)' : ''}` : `not started (${r.reason})`}`);
      recordingLine = recordingStatusLine(r);
    } catch (e) {
      console.error(`auto-record meeting ${meeting.id} failed unexpectedly: ${String(e?.name ?? 'Error')}`);
      if (parseChannelLink(meeting.location) && recorder) recordingLine = '⚠️ Not recorded: something went wrong while starting the recorder.';
    }
  }

  const content = job.kind === 'reminder' ? reminderText(meeting) : startText(meeting, { recordingLine });
  const res = await discord.postMessage(meeting.channel_id, {
    content,
    allowedMentions: allowedMentionsFor(meeting, { ping: true }),
  });

  if (res.ok) return finish('sent', null, { advance: true, meeting });

  const permanent = !res.retryable;
  if (permanent || job.attempts >= MAX_ATTEMPTS) {
    return finish('failed', res.error, { advance: true, meeting });
  }
  const delay = res.retryAfterSec ?? backoffSec(job.attempts);
  await retryJobLater(db, job.id, nowSec + delay, res.error);
  summary.retried = (summary.retried ?? 0) + 1;
}

/** Processes up to BATCH_SIZE due jobs. Never throws; returns a summary for logging. */
export async function runDueJobs({ db, discord, nowSec, recorder = null }) {
  const summary = { claimed: 0 };
  const jobs = await claimDueJobs(db, nowSec, BATCH_SIZE);
  summary.claimed = jobs.length;
  for (const job of jobs) {
    try {
      await processJob({ db, discord, nowSec, recorder }, job, summary);
    } catch (e) {
      // Unexpected error (e.g. database hiccup). Leave the job leased: it is re-claimed once
      // the lease expires, so it is retried rather than lost.
      summary.errors = (summary.errors ?? 0) + 1;
      console.error(`job ${job.id} (${job.kind}) failed unexpectedly:`, e?.message ?? e);
    }
  }
  if (new Date(nowSec * 1000).getUTCMinutes() === 0) {
    try {
      await pruneOld(db, nowSec);
    } catch (e) {
      console.error('prune failed:', e?.message ?? e);
    }
  }
  return summary;
}
