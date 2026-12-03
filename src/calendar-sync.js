// Google Calendar sync. runCalendarSync() is called by the cron trigger right after the reminder
// scheduler. Commands only mark meetings "dirty"; this step does the slow calls to Google, because a
// slash command has 3 seconds and the bridge can take longer.
//
// Safety properties (by design):
//  - Retries are safe: the event id is chosen and stored before the first call, create is idempotent
//    on it, update is a patch, and cancel on a missing event succeeds.
//  - The action is chosen from the meeting's CURRENT state, not from what changed.
//  - No lost updates: a sync only clears the dirty flag if nobody changed the meeting while the call
//    to Google was in flight (version check in finishSync).
//  - Every failure is explained: the reason is stored (shown in /upcoming-meetings) and sent privately
//    to the organizer when a private follow-up is still possible.
import { withCheckedMeetLink } from './bridge.js';
import { bridgeTimeZone } from './time.js';
import { rruleFor, untilStamp } from './repeat.js';
import { getConnection } from './calendar-connections.js';
import { addToCalendarLink, channelNotice, disconnectAndNotify, guestLinkMessage, staleEventMessage } from './calendar-failure.js';
import {
  claimDirtyMeetings,
  clearFollowup,
  finishSync,
  getCalendarAccount,
  getMeeting,
  getTeam,
  listGuests,
  markMeetingDirty,
  retrySyncLater,
} from './store.js';
import { calendarCreatedNote, calendarFailureNote, calendarFailurePublic, meetLinkText } from './messages.js';
import { MAX_ATTEMPTS, backoffSec } from './scheduler.js';

// Each meeting costs two outbound requests (POST + GET) plus Discord messages, and the Workers Free
// plan limits subrequests per invocation, so keep the batch small. The rest wait for the next minute.
export const SYNC_BATCH_SIZE = 2;

const bump = (summary, key) => {
  summary[key] = (summary[key] ?? 0) + 1;
};

/** Which call to make, from the meeting's current state. null = nothing to do, just clear the flags. */
export function chooseAction(m) {
  if (m.status === 'cancelled') return m.gcal_event_id ? 'cancel' : null;
  if (m.status === 'active') return m.gcal_created ? 'update' : 'create';
  return null; // done
}

/**
 * An Apps Script (Code.gs) deployed before 2026-11-29 ignores `rrule` and only repeats 'weekly' meetings, so it saves a daily or
 * weekdays meeting as a single event. The current Code.gs answers with the rule it saved (`recurrence`); when that is missing or
 * different for one of the new repeats, the meeting keeps this error (shown in /upcoming-meetings) instead of looking synced.
 * A Code.gs from before 2026-12-03 also ignores `until`, so its event repeats with no end: that is reported the same way.
 * The direct Google sign-in (OAuth) path always sends the rule itself.
 */
export function staleScriptRepeat(m, res) {
  if (providerOf(m) === 'oauth' || !m.repeat || m.repeat === 'none') return null;
  const saved = String(res.recurrence ?? '');
  if ((m.repeat === 'daily' || m.repeat === 'weekdays') && saved.replace(/;UNTIL=[^;]*/, '') !== rruleFor(m.repeat, m.start_at, m.timezone)) {
    return 'the Google event was saved as a single event, not a repeating one: your Apps Script (Code.gs) is older than the daily and weekdays repeats. Paste the new Code.gs into your Apps Script project, deploy a new version, then change this meeting again (for example its time) to update the event.';
  }
  if (untilStamp(m.repeat_until) && !/;UNTIL=/.test(saved)) {
    return 'the Google event repeats with no end date: your Apps Script (Code.gs) is older than the end date for repeats, so Google Calendar keeps showing the meeting after the last one. Discord stops at the end as usual. Paste the new Code.gs into your Apps Script project, deploy a new version, then change this meeting again (for example its time) to update the event.';
  }
  return null;
}

function buildPayload(m, action, guests) {
  const payload = { action, eventId: m.gcal_event_id };
  if (action === 'cancel') return { ...payload, sendInvites: true };
  if (action === 'cancel_instance') {
    // One occurrence of the Google series (the one that was at originalStartSec) is cancelled. The series is not changed.
    return { ...payload, originalStartSec: m.gcal_skip_start_at, sendInvites: true };
  }
  if (action === 'move_instance') {
    // One occurrence of the Google series: the one that was at originalStartSec moves to startSec. The series is not changed.
    return {
      ...payload,
      originalStartSec: m.regular_start_at,
      startSec: m.start_at,
      durationMin: m.duration_min,
      timezone: bridgeTimeZone(m.timezone),
      sendInvites: true,
    };
  }
  return {
    ...payload,
    title: m.name,
    startSec: m.regular_start_at ?? m.start_at, // the series' own time: a next meeting moved on its own is a separate action
    durationMin: m.duration_min,
    timezone: bridgeTimeZone(m.timezone),
    repeat: m.repeat,
    // The exact recurrence rule (src/repeat.js), so the Google side never has to know the repeat names. Code.gs before 2026-11-29
    // reads only `repeat` and knows only 'weekly' (see staleScriptRepeat).
    rrule: rruleFor(m.repeat, m.start_at, m.timezone),
    // The series' end, sent apart from `rrule` (the receiver adds ";UNTIL=" itself): a Code.gs from before 2026-12-03 accepts only
    // the rules above and would refuse the whole event, so it still saves it, with no end (staleScriptRepeat says so). null = no end.
    until: m.repeat && m.repeat !== 'none' ? untilStamp(m.repeat_until) : null,
    location: m.location ?? '',
    description: `Discord: https://discord.com/channels/${m.guild_id}/${m.channel_id}`,
    guests,
    meet: m.gcal_meet !== 0, // can only be chosen when the event is created; Google cannot add or remove it later
    sendInvites: true,
  };
}

const OLD_SCRIPT_MOVE =
  'your Apps Script (Code.gs) is older than "move only the next meeting", so Google Calendar still shows that meeting at its usual time. Paste the new Code.gs into your Apps Script project, deploy a new version, then move the meeting again.';

const OLD_SCRIPT_SKIP =
  'your Apps Script (Code.gs) is older than "cancel only the next meeting", so Google Calendar still shows that meeting. Delete that one occurrence in Google Calendar yourself, or paste the new Code.gs into your Apps Script project and deploy a new version for next time.';

const clearInstanceMove = (db, id) => db.prepare('UPDATE meetings SET gcal_instance_move = 0 WHERE id = ?').bind(id).run();
const clearSkip = (db, id) => db.prepare('UPDATE meetings SET gcal_skip_start_at = NULL WHERE id = ?').bind(id).run();

/** The interaction token saved with the meeting, if it can still be used for a private message. */
function validFollowup(m, nowSec) {
  return m.gcal_followup_token && m.gcal_followup_app_id && m.gcal_followup_expires > nowSec
    ? { appId: m.gcal_followup_app_id, token: m.gcal_followup_token }
    : null;
}

async function tellOrganizer({ db, discord, nowSec }, m, content) {
  const followup = validFollowup(m, nowSec);
  if (!followup) {
    await clearFollowup(db, m.id); // expired (or never saved): drop it
    return { sent: false, reason: 'the private follow-up window (15 minutes) has passed' };
  }
  const res = await discord.sendFollowup(followup.appId, followup.token, { content });
  await clearFollowup(db, m.id); // used or dead either way
  if (!res.ok) console.warn(`calendar sync: private follow-up for meeting ${m.id} failed: ${res.error}`);
  return res.ok ? { sent: true } : { sent: false, reason: res.error };
}

async function giveUp(ctx, m, action, error, version, summary) {
  const { db, discord } = ctx;
  // A move that failed for good is dropped, so a later change of the meeting is not mistaken for it (moving it again retries).
  if (action === 'move_instance') await clearInstanceMove(db, m.id);
  if (action === 'move_instance' && /unknown action/.test(String(error))) error = OLD_SCRIPT_MOVE;
  // A skip that failed for good is dropped too: Discord has already moved on to the meeting after it (the note says so).
  if (action === 'cancel_instance') await clearSkip(db, m.id);
  if (action === 'cancel_instance' && /unknown action/.test(String(error))) error = OLD_SCRIPT_SKIP;
  await finishSync(db, m.id, version, { error });
  bump(summary, 'failed');
  const told = await tellOrganizer(ctx, m, calendarFailureNote(m, { action, error, attempts: m.gcal_attempts + 1 }));
  const pub = await discord.postMessage(m.channel_id, {
    content: calendarFailurePublic(m, { organizerTold: told.sent }),
    allowedMentions: { parse: [] },
  });
  if (!pub.ok) console.warn(`calendar sync: could not post the failure notice for meeting ${m.id}: ${pub.error}`);
}

/**
 * The PM's Google sign-in no longer works (res.code is 'invalid_grant', or 'not_connected' because an earlier failure already
 * disconnected them). The first time, they are disconnected and DMed a reconnect link; the meeting's channel gets an
 * "Add to Google Calendar" link so the meeting still reaches calendars. The Discord meeting and its reminders are not affected.
 */
async function signInLost(ctx, m, action, res, guests, version, summary) {
  const { db, discord, google, nowSec } = ctx;
  // The channel's link never carries guest emails (see calendar-failure.js); only the private message to the PM does.
  const link = action === 'cancel' ? null : addToCalendarLink(m, []);
  const privateNote = action === 'create' ? guestLinkMessage(m, addToCalendarLink(m, guests)) : action === 'update' ? staleEventMessage(m) : null;

  let told = false;
  let reconnectText = null;
  if (res.code === 'invalid_grant') {
    const out = await disconnectAndNotify({
      db,
      discord,
      signIn: google?.signIn,
      userId: m.gcal_owner_id,
      teamId: m.guild_id,
      nowSec,
      extraMessages: privateNote ? [privateNote] : [],
    });
    told = out.dmSent;
    reconnectText = out.reconnectText;
  }
  bump(summary, 'signInLost');

  // A cancellation has nothing to add to a calendar: it gets the usual failure notes (the event may still exist).
  if (action === 'cancel') return giveUp(ctx, m, action, res.error, version, summary);

  await finishSync(db, m.id, version, { error: res.error });
  bump(summary, 'failed');
  if (!told) {
    // The DM did not go through, or the PM was already disconnected: use the private reply to their command if it is still valid.
    const text = reconnectText ?? `${res.error}

${privateNote}`;
    told = (await tellOrganizer(ctx, m, text)).sent;
  }
  const post = await discord.postMessage(m.channel_id, { content: channelNotice(m, action, link, { organizerTold: told }), allowedMentions: { parse: [] } });
  if (!post.ok) console.warn(`calendar sync: could not post the calendar link for meeting ${m.id}: ${post.error}`);
}

async function afterCreate(ctx, m, res) {
  const { db, discord } = ctx;
  const link = m.gcal_meet !== 0 ? res.meetLink || '' : '';
  let linkPosted = false;
  let linkPostError = null;
  if (link) {
    const post = await discord.postMessage(m.channel_id, { content: meetLinkText(m, link), allowedMentions: { parse: [] } });
    linkPosted = post.ok;
    linkPostError = post.ok ? null : post.error;
    if (!post.ok) console.warn(`calendar sync: could not post the Meet link for meeting ${m.id}: ${post.error}`);
  }
  const team = m.guest_team_key ? await getTeam(db, m.guild_id, m.guest_team_key) : null;
  const guestCount = team ? (await listGuests(db, m.guild_id, team.team_key)).length : 0;
  await tellOrganizer(ctx, m, calendarCreatedNote(m, {
    account: await accountEmail(db, m),
    teamName: team?.name ?? null,
    guestCount,
    meetRequested: m.gcal_meet !== 0,
    meetLink: link,
    meetLinkRejected: Boolean(res.meetLinkRejected),
    linkPosted,
    linkPostError,
  }));
}

/** Which Google connection a meeting goes through, fixed when it was first put on a calendar. NULL (every older meeting) = the Apps Script bridge. */
export const providerOf = (m) => (m.gcal_provider === 'oauth' ? 'oauth' : 'bridge');

/** The Google account address the meeting's calendar belongs to, for the organiser's note. */
async function accountEmail(db, m) {
  if (providerOf(m) === 'oauth') return (await getConnection(db, m.gcal_owner_id))?.google_email;
  return (await getCalendarAccount(db, m.gcal_owner_id))?.account_email;
}

async function processMeeting(ctx, m, summary) {
  const { db, bridge, google } = ctx;
  const version = m.gcal_version;
  const base = chooseAction(m);
  // A next meeting skipped (/cancel-meeting apply_to:next) or moved on its own (/update-meeting apply_to:next) on an event that
  // exists: cancel or move that one Google occurrence. Both cannot wait at once (the commands refuse while one is on its way).
  const action =
    base === 'update' && m.gcal_skip_start_at ? 'cancel_instance'
    : base === 'update' && m.gcal_instance_move && m.regular_start_at ? 'move_instance'
    : base;
  if (!action) {
    // Cancelled with no event, or the meeting is over. If its event was never created, say so instead of clearing silently.
    const neverCreated = m.status === 'done' && m.gcal_event_id && !m.gcal_created;
    await finishSync(db, m.id, version, {
      error: neverCreated ? 'the meeting ended before it could be added to Google Calendar' : null,
    });
    return bump(summary, 'cleared');
  }

  const guests = action !== 'cancel' && action !== 'cancel_instance' && m.guest_team_key ? await listGuests(db, m.guild_id, m.guest_team_key) : [];
  let raw;
  if (providerOf(m) === 'oauth') {
    // The organiser's own Google sign-in, used only for the server the meeting is in (a connection from another server is refused).
    if (!google || !m.gcal_owner_id) {
      return giveUp(ctx, m, action, 'Google sign-in is not set up on this bot, so this meeting cannot be synced. Tell the server admin.', version, summary);
    }
    // meetingId goes into the event's private properties so the event can always be traced back to its meeting.
    raw = await google.call({ ownerId: m.gcal_owner_id, teamId: m.guild_id, nowSec: ctx.nowSec }, { ...buildPayload(m, action, guests), meetingId: m.id });
  } else {
    if (!bridge) {
      return giveUp(ctx, m, action, 'the Apps Script calendar bridge is not enabled on this bot (BRIDGE_SECRET is not set), so this meeting cannot be synced. Tell the server admin.', version, summary);
    }
    const account = m.gcal_owner_id ? await getCalendarAccount(db, m.gcal_owner_id) : null;
    if (!account) {
      return giveUp(
        ctx,
        m,
        action,
        'the owner of this calendar event has disconnected their Google Calendar (or never connected it), so it can no longer be synced.',
        version,
        summary,
      );
    }
    raw = await bridge.call(account.script_url, buildPayload(m, action, guests));
  }
  // The Meet link is checked again here, where it is about to be posted and stored: the Apps Script is each organiser's own, and a
  // link from either route must really be a meet.google.com address.
  const res = raw.ok ? withCheckedMeetLink(raw) : raw;

  if (res.ok) {
    if (action === 'cancel') {
      await finishSync(db, m.id, version);
      return bump(summary, 'cancelled');
    }
    if (action === 'cancel_instance') {
      await clearSkip(db, m.id);
      await finishSync(db, m.id, version);
      return bump(summary, 'skipped');
    }
    if (action === 'move_instance') {
      await clearInstanceMove(db, m.id);
      await finishSync(db, m.id, version);
      return bump(summary, 'moved');
    }
    await finishSync(db, m.id, version, { created: true, meetLink: m.gcal_meet !== 0 ? res.meetLink : null, error: staleScriptRepeat(m, res) });
    bump(summary, action === 'create' ? 'created' : 'updated');
    if (action === 'create') {
      // The event already existed (a retry after a lost answer): send one more update so it converges.
      if (res.created === false) await markMeetingDirty(db, m.id);
      // Cancelled while the call was in flight: the next run deletes the event, so don't announce its link.
      const current = await getMeeting(db, m.id);
      if (current?.status === 'active') await afterCreate(ctx, m, res);
      else await clearFollowup(db, m.id);
    }
    return;
  }

  if (providerOf(m) === 'oauth' && (res.code === 'invalid_grant' || res.code === 'not_connected')) {
    return signInLost(ctx, m, action, res, guests, version, summary);
  }

  const attempts = m.gcal_attempts + 1;
  if (res.retryable && attempts < MAX_ATTEMPTS) {
    await retrySyncLater(db, m.id, ctx.nowSec + backoffSec(attempts), `${res.error} (attempt ${attempts} of ${MAX_ATTEMPTS}, will retry)`);
    return bump(summary, 'retried');
  }
  return giveUp(ctx, m, action, res.error, version, summary);
}

/** Syncs up to SYNC_BATCH_SIZE dirty meetings. Never throws; returns a summary for logging. */
export async function runCalendarSync({ db, discord, bridge = null, google = null, nowSec }) {
  const summary = { claimed: 0 };
  const ctx = { db, discord, bridge, google, nowSec };
  const meetings = await claimDirtyMeetings(db, nowSec, SYNC_BATCH_SIZE);
  summary.claimed = meetings.length;
  for (const m of meetings) {
    try {
      await processMeeting(ctx, m, summary);
    } catch (e) {
      // Unexpected error (code or database problem). Record it where the user can see it and retry.
      bump(summary, 'errors');
      const message = `unexpected error: ${e?.message ?? e}`;
      console.error(`calendar sync of meeting ${m.id} failed unexpectedly:`, e?.stack ?? e);
      try {
        const attempts = m.gcal_attempts + 1;
        if (attempts < MAX_ATTEMPTS) await retrySyncLater(db, m.id, nowSec + backoffSec(attempts), message);
        else await giveUp(ctx, m, chooseAction(m) ?? 'update', message, m.gcal_version, summary);
      } catch (inner) {
        console.error(`could not record the failure of meeting ${m.id}:`, inner?.message ?? inner);
      }
    }
  }
  return summary;
}
