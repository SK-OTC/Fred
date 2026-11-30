// The /help reply: a short guide to every command. Discord caps a message at 2000 characters (a test checks it).
// The admin section is only shown to people with Manage Server, who are the only ones who can run /recording.

const MEETINGS = [
  '**Meetings**',
  '`/new-meeting` Schedule a meeting (pick a saved preset or past meeting to reuse its settings)',
  '`/update-meeting` Change a meeting. Anyone can move its date or time; other changes are for its creator or admins',
  '`/cancel-meeting` Cancel a meeting, or with `apply_to:next` skip only the next one',
  '`/upcoming-meetings` Show upcoming meetings in this server',
  '`/set-timezone` Set your timezone once, so the times you type are read correctly',
];

const PRESETS = [
  '**Presets**',
  '`/add-update-preset` Save meeting settings to reuse, or edit a saved preset',
  '`/meeting-presets` Show the saved presets',
  '`/delete-preset` Delete a preset',
];

const CALENDAR = [
  '**Google Calendar and guests**',
  '`/calendar` Connect or disconnect your Google Calendar',
  '`/add-team` Add email addresses to a guest team',
  '`/remove-team-member` Remove addresses from a team, or delete the team with `all:True`',
  '`/show-teams` Show your guest teams',
];

const RECORDING = [
  '**Recording**',
  '`/start-recording` Record, transcribe and summarise a voice channel meeting',
  '`/stop-recording` End the recording now; the transcript and summary follow',
  'A meeting whose location is a Discord voice channel link records by itself when it starts.',
];

const ADMIN = [
  '**Admins (Manage Server)**',
  '`/recording setup` Create or change a recording setup, or the server\'s glossary, language and time zone',
  '`/recording list` Show every recording setup',
  '`/recording delete` Delete a recording setup',
];

export function helpText({ admin = false } = {}) {
  const sections = [MEETINGS, PRESETS, CALENDAR, RECORDING];
  if (admin) sections.push(ADMIN);
  return ['**Commands** (only you can see this)', ...sections.map((s) => s.join('\n'))].join('\n\n');
}
