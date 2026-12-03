// Slash command definitions, shared by the registration script and the tests.
// Discord requires every required option to come before the optional ones.

const T = { SUB_COMMAND: 1, STRING: 3, INTEGER: 4, BOOLEAN: 5, CHANNEL: 7, ROLE: 8 };
const CHANNEL_TYPES = [0, 2, 5]; // text, voice (its text chat), announcement
const VOICE_ONLY = [2];
const TEXT_ONLY = [0, 5]; // text, announcement
const MANAGE_SERVER = '32'; // Discord permission bit 1<<5, sent as a string

const opt = (type, name, description, extra = {}) => ({ type, name, description, ...extra });

const scheduleOptions = {
  channel: opt(T.CHANNEL, 'channel', 'Where reminders are posted (default: this channel)', {
    channel_types: CHANNEL_TYPES,
  }),
  // Autocomplete suggests the server's voice channels (as links, so the meeting records by itself); any other text still works.
  location: opt(T.STRING, 'location', 'Pick a voice channel, or type a link or place (on update: "none" clears it)', {
    max_length: 200,
    autocomplete: true,
  }),
  reminder: opt(T.STRING, 'reminder', 'How long before to remind: 2h, 1h30min, 15min (plain number = hours, 0 = none)', {
    max_length: 20,
  }),
  timezone: opt(T.STRING, 'timezone', 'Timezone for the date/time you typed (default: your /set-timezone)', {
    autocomplete: true,
  }),
  duration: opt(T.STRING, 'duration', 'How long the meeting is: 1h, 90min, 1h30min (15 min to 2 h, default 1 h)', {
    max_length: 20,
  }),
  team: opt(T.STRING, 'team', 'Guest team to invite to the Google Calendar event, or "none"', { autocomplete: true }),
  // One choice for both: a Meet link only exists on a calendar event. The handlers turn it back into calendar + meet
  // (see calendarChoice in commands.js).
  calendar: opt(T.STRING, 'calendar', 'Google Calendar event and Meet link (default: both, if your calendar is connected)', {
    choices: [
      { name: 'Add to Google Calendar with a Meet link', value: 'meet' },
      { name: 'Add to Google Calendar, no Meet link', value: 'no_meet' },
      { name: "Don't add to Google Calendar", value: 'off' },
    ],
  }),
  repeat: opt(T.STRING, 'repeat', 'Repeat at the same local time?', {
    choices: [
      { name: 'No (one-off)', value: 'none' },
      { name: 'Daily', value: 'daily' },
      { name: 'Weekdays (Mon-Fri)', value: 'weekdays' },
      { name: 'Weekly', value: 'weekly' },
    ],
  }),
  // The values are the keys of REPEAT_FOR in repeat.js (a test keeps the two the same).
  repeat_for: opt(T.STRING, 'repeat_for', 'How long it repeats: default 1 month, max 1 year (on update: from the next meeting)', {
    choices: [
      { name: '2 weeks', value: '2w' },
      { name: '1 month', value: '1m' },
      { name: '2 months', value: '2m' },
      { name: '3 months', value: '3m' },
      { name: '6 months', value: '6m' },
      { name: '1 year', value: '1y' },
    ],
  }),
  ping: opt(T.ROLE, 'ping', 'Role to mention when the meeting is scheduled, at the reminder and at the start'),
  // Only offered (autocomplete) when the location is a Discord voice channel link; the handlers refuse it for any other location.
  recording_setup: opt(T.STRING, 'recording_setup', 'Recording setup, for a Discord voice channel location only (default: Default)', {
    max_length: 50,
    autocomplete: true,
  }),
};

// Discord's role picker takes one role per option, so extra roles get their own options.
// Passing any of these replaces the whole set of roles to ping.
export const PING_OPTION_NAMES = ['ping', 'ping_2', 'ping_3', 'ping_4'];
const pingOptions = PING_OPTION_NAMES.map((name, i) =>
  i === 0 ? scheduleOptions.ping : opt(T.ROLE, name, 'Another role to mention (same times as the first role)'),
);

// Every command is top-level, so each shows up on its own in Discord's slash menu.
// Only /recording (setup, list, delete) has subcommands.
const emailsText = 'One or many email addresses, separated by commas, semicolons or spaces';
const guestEmails = opt(T.STRING, 'emails', emailsText, { required: true, max_length: 6000 });
const teamRequired = opt(T.STRING, 'team', 'Team name', { required: true, max_length: 50, autocomplete: true });

export const COMMANDS = [
  {
    name: 'new-meeting',
    description: 'Schedule a meeting, or schedule a saved preset / past meeting again',
    contexts: [0], // servers only
    options: [
      opt(T.STRING, 'name', 'Meeting name (pick a saved preset or past meeting to reuse its settings)', {
        required: true,
        max_length: 80,
        autocomplete: true,
      }),
      opt(T.STRING, 'date', 'YYYY-MM-DD, "today", or "tomorrow"', { required: true }),
      opt(T.STRING, 'time', 'Start time, e.g. 15:00 or 3pm (default: the saved time of a reused preset)'),
      scheduleOptions.channel,
      scheduleOptions.location,
      scheduleOptions.reminder,
      scheduleOptions.timezone,
      scheduleOptions.repeat,
      scheduleOptions.repeat_for,
      ...pingOptions,
      scheduleOptions.duration,
      scheduleOptions.team,
      scheduleOptions.calendar,
      scheduleOptions.recording_setup,
    ],
  },
  {
    name: 'update-meeting',
    description: 'Change an existing meeting',
    contexts: [0],
    options: [
      opt(T.STRING, 'name', 'Which meeting', { required: true, autocomplete: true }),
      opt(T.STRING, 'new_name', 'Rename it', { max_length: 80 }),
      opt(T.STRING, 'date', 'New date: YYYY-MM-DD, "today", or "tomorrow"'),
      opt(T.STRING, 'time', 'New time, e.g. 15:00 or 3pm'),
      opt(T.STRING, 'apply_to', 'Repeating meeting: move only the next one, or all of them (default: all)', {
        choices: [
          { name: 'This and all later meetings', value: 'all' },
          { name: 'Only the next meeting', value: 'next' },
        ],
      }),
      scheduleOptions.channel,
      scheduleOptions.location,
      scheduleOptions.reminder,
      scheduleOptions.timezone,
      scheduleOptions.repeat,
      scheduleOptions.repeat_for,
      ...pingOptions,
      scheduleOptions.duration,
      scheduleOptions.team,
      scheduleOptions.calendar,
      scheduleOptions.recording_setup,
    ],
  },
  {
    name: 'cancel-meeting',
    description: 'Cancel a meeting and its reminders',
    contexts: [0],
    options: [
      opt(T.STRING, 'name', 'Which meeting', { required: true, autocomplete: true }),
      opt(T.STRING, 'apply_to', 'Repeating meeting: cancel only the next one, or the whole series (default: whole series)', {
        choices: [
          { name: 'The whole series', value: 'all' },
          { name: 'Only the next meeting', value: 'next' },
        ],
      }),
    ],
  },
  {
    name: 'upcoming-meetings',
    description: 'Show upcoming meetings in this server',
    contexts: [0],
  },
  {
    name: 'add-update-preset',
    description: 'Save meeting settings to reuse later (or edit a saved preset)',
    contexts: [0],
    options: [
      opt(T.STRING, 'name', 'Preset name', { required: true, max_length: 80, autocomplete: true }),
      opt(T.STRING, 'time', 'Usual start time, e.g. 15:00 or 3pm ("none" clears it)'),
      scheduleOptions.channel,
      scheduleOptions.location,
      scheduleOptions.reminder,
      scheduleOptions.timezone,
      scheduleOptions.repeat,
      scheduleOptions.repeat_for,
      ...pingOptions,
      scheduleOptions.duration,
      scheduleOptions.team,
      scheduleOptions.calendar,
      scheduleOptions.recording_setup,
    ],
  },
  {
    name: 'meeting-presets',
    description: 'Show the saved meeting presets in this server',
    contexts: [0],
  },
  {
    name: 'delete-preset',
    description: 'Delete a saved preset',
    contexts: [0],
    options: [opt(T.STRING, 'name', 'Which preset', { required: true, autocomplete: true })],
  },
  {
    name: 'add-team',
    description: 'Add email addresses to a guest team (creates the team the first time)',
    contexts: [0],
    options: [teamRequired, guestEmails],
  },
  {
    // Give either emails (remove those people) or all:True (delete the whole team); the handler refuses neither and both.
    name: 'remove-team-member',
    description: 'Remove email addresses from a guest team, or delete the whole team (all:True)',
    contexts: [0],
    options: [
      teamRequired,
      opt(T.STRING, 'emails', `${emailsText} (or use all:True)`, { max_length: 6000 }),
      opt(T.BOOLEAN, 'all', 'Delete the whole team and every address on it'),
    ],
  },
  {
    name: 'show-teams',
    description: 'Show your guest teams, or the addresses on one team',
    contexts: [0],
    options: [opt(T.STRING, 'team', 'Team name (leave out to list your teams)', { max_length: 50, autocomplete: true })],
  },
  {
    // No subcommands: it shows whether you are connected, with a Connect or Disconnect button (see cmdCalendar).
    name: 'calendar',
    description: 'See whether your Google Calendar is connected, and connect or disconnect it',
    contexts: [0],
    options: [opt(T.STRING, 'url', 'Only if you use the older Apps Script bridge: your web app URL (ends in /exec)', { max_length: 300 })],
  },
  {
    // Admin only: only people with Manage Server see it by default (server admins can change that in Discord's settings). The
    // handlers check the permission again, so hiding the command is a convenience, not the protection. Discord applies this to the
    // whole command, which is why /start-recording and /stop-recording (for everyone) are not subcommands of it.
    name: 'recording',
    description: 'Recording setups: where transcripts and summaries go, and the server\'s glossary (admins only)',
    contexts: [0],
    default_member_permissions: MANAGE_SERVER,
    options: [
      opt(T.SUB_COMMAND, 'setup', 'Create or change a recording setup: where transcripts and summaries go (just the name = show it)', {
        options: [
          opt(T.STRING, 'name', 'Setup name. "Default" is used by /start-recording and by meetings that pick none', { required: true, max_length: 50, autocomplete: true }),
          opt(T.CHANNEL, 'private_channel', 'Named setups only: private text channel for the transcript file', { channel_types: TEXT_ONLY }),
          opt(T.CHANNEL, 'summary_channel', 'Named setups only: channel for the summary and its link (default: with the transcript)', { channel_types: TEXT_ONLY }),
          opt(T.STRING, 'clear', 'Blank a channel (transcript: where recording starts; summary: with transcript), or clear glossary', {
            choices: [
              { name: 'private_channel', value: 'private_channel' },
              { name: 'summary_channel', value: 'summary_channel' },
              { name: 'all channels', value: 'all' },
              { name: 'glossary (Default only)', value: 'glossary' },
              { name: 'timezone (Default only)', value: 'timezone' },
            ],
          }),
          opt(T.BOOLEAN, 'post', 'Default only, whole server: let named setups post in channels (default: on)'),
          opt(T.STRING, 'glossary', 'Default only, whole server: correct spellings, comma-separated (LiteCut=Lite Cut adds a mishearing)', { max_length: 500 }),
          opt(T.STRING, 'language', 'Default only, whole server: spoken language, a 2-letter code such as en, es, fr (default: en)', { max_length: 3 }),
          opt(T.STRING, 'timezone', "Default only, whole server: recordings' time zone when the meeting or starter has none", { max_length: 64, autocomplete: true }),
        ],
      }),
      opt(T.SUB_COMMAND, 'list', 'Show every recording setup and the whole-server settings'),
      opt(T.SUB_COMMAND, 'delete', 'Delete a recording setup (meetings that use it fall back to Default)', {
        options: [opt(T.STRING, 'name', 'Recording setup to delete', { required: true, max_length: 50, autocomplete: true })],
      }),
    ],
  },
  {
    name: 'start-recording',
    description: 'Record, transcribe and summarise a voice channel meeting',
    contexts: [0],
    options: [
      opt(T.CHANNEL, 'channel', 'Voice channel to record (default: the one you are in now)', { channel_types: VOICE_ONLY }),
    ],
  },
  {
    name: 'stop-recording',
    description: 'End the recording now: the bot leaves, then sends the transcript and summary',
    contexts: [0],
    options: [
      opt(T.CHANNEL, 'channel', 'Which voice channel (only needed if more than one is being recorded)', { channel_types: VOICE_ONLY }),
      opt(T.BOOLEAN, 'force', 'Clear a stuck recording that will not stop (the bot may need to be removed by hand)'),
    ],
  },
  {
    name: 'set-timezone',
    description: 'Set your timezone for meeting times you type',
    contexts: [0],
    options: [opt(T.STRING, 'timezone', 'e.g. America/Chicago, Europe/London, Asia/Karachi', { required: true, autocomplete: true })],
  },
  {
    name: 'help',
    description: 'Show what each command does',
    contexts: [0],
  },
];
