# Meeting-time bot

Discord slash commands that post meeting times (as Discord timestamps, so everyone sees their own timezone) and send automatic reminders. Runs on **Cloudflare Workers + D1**: no server, no credit card.

```
/set-timezone  timezone:America/Chicago          (once per person)

/new-meeting  name:Team Sync  date:2026-11-20  time:3pm
                      [channel] [location] [reminder:2h] [timezone] [repeat:daily|weekdays|weekly] [repeat_for:2w|1m|2m|3m|6m|1y] [ping:@role ping_2 ... ping_4]
/update-meeting  name:Team Sync  [new_name] [date] [time] [apply_to:all|next] [channel] [location] [reminder] [timezone] [repeat] [repeat_for] [ping]
/cancel-meeting  name:Team Sync  [apply_to:all|next]
/upcoming-meetings

/add-update-preset  name:Team Sync  [time:3pm] [channel] [location] [reminder] [timezone] [repeat] [repeat_for] [ping]
/meeting-presets
/delete-preset name:Team Sync

/help                                            (what each command does; admins also see /recording)
```

**Presets and reuse.** Save a meeting's settings once with `/add-update-preset`, then run `/new-meeting name:Team Sync date:2026-11-27`: when `name` matches a saved preset, its settings (time, location, reminder, pings, duration, team, channel, repeat) are reused, and anything you add (a different `time`, `location`, `reminder`, and so on) applies to that one meeting only. If there is no preset with that name, `create` reuses the latest past meeting with that name, at the same local time. The private confirmation always says when saved settings were used; to start from scratch, use a new name. A brand-new name needs a `time`, as before. Running `/add-update-preset` on an existing name changes only the options you pass (`time:none` or `location:none` clears them).

## What it does

| Moment | Message |
|---|---|
| Command run | Announcement with the time in each reader's timezone, plus how it was interpreted (for example "Entered as Fri, Nov 20, 3:00 PM (America/Chicago)"). A **new** meeting starts with a mention of its `ping` roles; an update does not mention anyone |
| Before the start (default 15 min; `2h`, `1h30min`, `15min`; a plain number means hours; `0` = off) | "⏰ Team Sync starts in 15 minutes", pinging the optional role |
| Start time | "🚀 Team Sync is starting now!" |

Behaviour worth knowing:

- **Timezones.** Discord never tells a bot a user's timezone, so each person runs `/set-timezone` once, or passes `timezone` on a command. Daylight-saving edge cases are handled: a time that does not exist (spring forward) is rejected, and one that happens twice (fall back) uses the first occurrence and says so.
- **Date input.** `YYYY-MM-DD`, `today`, or `tomorrow`. Time: `15:00` or `3pm`.
- **Who can update.** Anyone in the server can move a meeting (`date`, `time`, `timezone`, `apply_to`), even one they did not create; the public "Meeting updated" notice then says who changed it (without pinging them). Every other option needs the meeting's creator or someone with Manage Server. On a meeting synced to Google Calendar, the move is sent through the calendar owner's account as usual.
- **Update.** Only the options you pass change. `time` alone keeps the date, `date` alone keeps the time. `location: none` clears the location. Reminders already sent are never re-sent after an edit. A `timezone`-only update keeps the same instant and changes how repeats are anchored.
- **Moving one meeting of a series: `apply_to`** (on `/update-meeting`, with a new `date` or `time`; since 2026-11-29,
  migration 0023).
  - `apply_to:all` (**This and all later meetings**, the default, as before): the series moves. `time` alone keeps the series'
    date. If the next meeting had been moved on its own, that move is replaced.
  - `apply_to:next` (**Only the next meeting**): only the upcoming meeting moves; every later one keeps its usual time, and once
    the moved meeting has happened the series goes on as usual. Rules: only `date`/`time` may change with it (other options are
    refused; change them separately, for every meeting); the moved meeting must stay before the one after it; moving it earlier is
    fine; a weekdays series may have its one moved meeting on a weekend; moving it back to its usual time undoes the move. Only the
    NEXT meeting can be moved on its own, not a later one. A one-off meeting ignores `apply_to`.
  - **Google Calendar:** `apply_to:next` moves just that occurrence of the Google event (Google's `events.instances` with
    `originalStart`, then a patch of that occurrence; guests get Google's update email for it). It is refused while another change
    is still on its way to Google, and for an event Google has not created yet. The Apps Script route needs the current Code.gs
    (an older copy answers "unknown action": the meeting then shows a calendar error saying to redeploy, and Discord keeps the move).
    Not known (Google does not document it): what Google does with that moved occurrence when the whole series is changed later.
- **Cancelling one meeting of a series: `apply_to`** (on `/cancel-meeting`; since 2026-11-29, migration 0024).
  - `apply_to:all` (**The whole series**, the default, as before): the meeting and all its reminders are cancelled.
  - `apply_to:next` (**Only the next meeting**): the next meeting does not happen (no reminder, start message or recording); the
    series goes on from the one after it at its usual time. A next meeting that had been moved on its own is the one skipped, and
    the series goes back to its usual time. Skipping again skips the one after. A one-off meeting ignores `apply_to` (it is cancelled).
    Same permission as cancelling: the creator or someone with Manage Server.
  - **Google Calendar:** only that occurrence is cancelled (found with `events.instances` by its original start, then its `status`
    is set to `cancelled`, Google's documented way; guests get Google's cancellation email for it). Refused while another change is
    still on its way to Google. An event Google has not created yet is simply created from the meeting after the skipped one. With
    an older Code.gs ("unknown action") the organiser is told to delete that occurrence in Google Calendar themselves.
- **Repeat:** `daily` (every day), `weekdays` (Monday to Friday) or `weekly` (same day each week), always at the same local
  wall-clock time in the meeting's time zone, across daylight-saving changes (`src/repeat.js`; daily and weekdays since
  2026-11-29, migration 0022). Weekdays are judged on the meeting zone's calendar, not UTC. A weekdays meeting must start (and
  stay, when moved) on a weekday; a weekend date is refused with a clear message. After each occurrence the meeting moves to its
  next one; a series that fell behind (the bot was down) resumes at the next future occurrence, never in the past.
- **How long it repeats (`repeat_for`, 2026-12-03, migration 0028):** 2 weeks, 1, 2, 3 or 6 months, or 1 year; 1 month when not
  chosen. The end is counted from the first meeting, in calendar months at the same local time (31 January + 1 month = 28 February),
  and no meeting starts at or after it (`meetings.repeat_until`). After the last meeting the series is done. Replies and
  `/upcoming-meetings` show the date of the last meeting. On `/update-meeting`, `repeat_for` counts from the next meeting; moving
  the whole series moves the end with it (same length); `apply_to:next` never changes the end; a meeting that starts repeating gets
  1 month, one that stops loses its end. A preset keeps its length for the meetings made from it; a reused past meeting does not
  (1 month unless `repeat_for` is typed). Meetings made before this change keep no end until `repeat_for` is set on them.
  `/cancel-meeting apply_to:next` on the last meeting is refused (cancel the meeting instead).
- **Google Calendar:** the event gets the matching rule: `FREQ=DAILY`, `FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR` or `FREQ=WEEKLY`. For a
  fixed-offset zone such as `-05:00` (sent to Google as UTC) the weekdays are moved to the UTC days they fall on. The Apps Script
  route needs the **current Code.gs** for daily and weekdays: an older deployed copy saves them as a single event, which the bot
  detects and shows as a calendar error in `/upcoming-meetings` (paste the new Code.gs, deploy a new version, then change the
  meeting again). The Google sign-in route needs nothing.
  The end goes to Google as `;UNTIL=` in UTC, one second before it (the form in Google's recurring events guide). It is sent
  apart from the rule (`until`), so a Code.gs from before 2026-12-03 still saves the event, with no end; the bot shows that as a
  calendar error too (paste the new Code.gs and deploy a new version). Discord stops at the end either way.
- **Permissions.** Anyone can create. Only the creator, or someone with Manage Server or Administrator, can update or cancel.
- **Accuracy.** Cloudflare cron runs once a minute, so messages go out within about a minute of their time.
- **Outages.** A message that is more than 10 minutes late is **skipped**, not sent, so nobody gets a misleading "starts in 5 minutes" an hour after the fact. Failed sends retry with backoff (about 1, 2 and 4 minutes); permanent errors such as missing channel permissions show up as a ⚠️ line in `/upcoming-meetings`. A worker that crashes mid-send is retried after 2 minutes, so the worst case is a duplicate message, never a silent miss.

## Google Calendar and Meet (optional)

When a meeting organizer schedules a meeting, the bot can also create a Google Calendar event **in that meeting organizer's own Google calendar**, with a Google Meet link, and Google emails the invite to a guest team. `update` changes the same event and `cancel` deletes it (guests get Google's update and cancellation emails), together with the Discord meeting and its reminders.

```
/calendar url:<your Apps Script web app URL>      (once per meeting organizer; plain /calendar shows status with a Disconnect button)
/add-team team:Design emails:a@gmail.com, b@gmail.com   (commas, semicolons or spaces; creates the team, you own it)
/remove-team-member team:Design emails:...  (or all:True to delete the whole team), /show-teams
/new-meeting ... [duration:90min] [team:Design | team:none] [calendar: with Meet link | no Meet link | don't add]
```

- **Setup.** Each meeting organizer deploys their own copy of `Code.gs` as an Apps Script web app (steps in `GOOGLE_CALENDAR.md`, Part A). The admin runs `npx wrangler secret put BRIDGE_SECRET` and shares the value with each meeting organizer, who stores it as the script property `BOT_SECRET`. Without `BRIDGE_SECRET` the feature is off and nothing else changes.
- **Who sees what.** The channel only gets the Meet link. Account names, guest counts, email addresses and every error go to the organizer privately. Teams are private to their owner (and Manage Server).
- **Google Meet** is on by default. Pick `calendar:` "Add to Google Calendar, no Meet link" for an event with no Meet link (guests are still invited). Google can't add or remove a Meet link once the event exists, so the choice can't be changed later on a meeting that is already on the calendar.
- **Duration** uses the same format as `reminder` (a plain number is hours, `min` for minutes): 15 minutes to 2 hours, default 1 hour.
- **When something fails.** The bot retries (about 1, 2 and 4 minutes), then tells the organizer the exact reason privately and posts only "Calendar sync failed for <name>. The organizer has been told." in the channel. The reason also shows in `/upcoming-meetings`.
- **Presets** also remember duration, team and the calendar on/off choice. A team is only used if the person scheduling owns it (or has Manage Server); otherwise the meeting is scheduled without guests and the private reply says so. The event always goes on the calendar of whoever runs `schedule`.
- **Limits.** `repeat` cannot be changed on a meeting that is on a Google Calendar (cancel and recreate). To remove the Google event, cancel the meeting. Changes made in Google are not seen by the bot.

## Setup (about 15 minutes, no card)

You need Node 20+ and a free Cloudflare account (email signup).

1. **Discord application.** Go to https://discord.com/developers/applications and create an application. Copy the **Application ID** and **Public Key** (General Information). On the **Bot** tab, create the bot and copy its **token**.
2. **Install.**
   ```bash
   npm install
   npx wrangler login
   ```
3. **Database.**
   ```bash
   npx wrangler d1 create meeting-bot
   ```
   Paste the printed `database_id` into `wrangler.toml`, then:
   ```bash
   npm run db:migrate:remote
   ```
4. **Secrets.**
   ```bash
   npx wrangler secret put DISCORD_PUBLIC_KEY
   npx wrangler secret put DISCORD_BOT_TOKEN
   ```
5. **Deploy.**
   ```bash
   npm run deploy
   ```
   Note the `https://meeting-time-bot.<your-subdomain>.workers.dev` URL it prints.
6. **Connect Discord to the Worker.** In the Developer Portal, General Information, set **Interactions Endpoint URL** to that URL and save. Discord sends a signed test request, and saving only succeeds if the Worker verifies it.
7. **Register the commands** (from your own machine):
   ```bash
   DISCORD_APPLICATION_ID=... DISCORD_BOT_TOKEN=... npm run register
   ```
   Add `DISCORD_GUILD_ID=<server id>` to register for one server only, which appears instantly while testing.
8. **Invite the bot** (replace `APP_ID`):
   `https://discord.com/oauth2/authorize?client_id=APP_ID&scope=bot%20applications.commands&permissions=3072`
   (permissions 3072 = View Channel + Send Messages). To ping roles that are not "mentionable", also grant **Mention @everyone, @here and All Roles**.
9. In your server, run `/set-timezone`, then `/new-meeting`.

The bot must be able to **view and send in the channel where reminders go**. If it cannot, the failure appears in `/upcoming-meetings`.

## Develop and test

```bash
npm test          # 49 unit tests against a real SQLite engine (no network)
npm run smoke     # end-to-end on the real Workers runtime with a local D1 and a mock Discord API
npm run dev       # local worker (copy .dev.vars.example to .dev.vars first)
```

`npm run smoke` signs requests like Discord does, runs the commands, fast-forwards a meeting, fires the cron trigger, and checks the message reaches the mock Discord API.

## Layout

```
src/index.js       Worker entry: interactions endpoint + cron trigger
src/commands.js    slash command handlers (create/update/cancel/list/set-timezone, autocomplete)
src/scheduler.js   reminder delivery: claim, send, retry, skip stale, roll repeating meetings forward
src/store.js       all SQL (D1)
src/time.js        timezone/DST-safe parsing and conversion
src/discord.js     signature verification + REST client
src/messages.js    message text
src/definitions.js command definitions (used by scripts/register-commands.mjs)
migrations/        D1 schema
```

## Limits and notes

- Cloudflare's free-plan limits (requests per day, queries per invocation, cron triggers) change; check the current numbers on Cloudflare's pricing and limits pages. The scheduler handles 5 messages per run and the rest on the next minute, which is plenty for a team.
- This bot only does scheduling and reminders. Call recording is a separate piece.
