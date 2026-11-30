// /recording setup | list | delete. Named recording setups say where a recording's transcript, summary and "recording ready" link go;
// the Default one also carries the whole server's settings: save, post, glossary, language and time zone. There is no voice channel allowlist:
// the bot records any voice channel Discord lets it join. Also planRecordingSetup, which /new-meeting, /update-meeting and
// /add-update-preset use to check and describe a meeting's choice.
//
// Only people with Manage Server can change setups. Every channel that is newly set is checked against Discord and gets a real
// message when the setup is saved (so a missing permission shows up now, not after a meeting), in the order private, summary, link:
// if one fails, nothing is saved and the more public channels have not been told anything.
import { fail, hasManagePerms, reply } from './replies.js';
import { NEEDS_MANAGE, TEXT_TYPES, channelProblem, respondLater } from './setup-commands.js';
import { getTranscriptSettings, resolveRouting, saveTranscriptSettings } from './recording-store.js';
import {
  DEFAULT_SETUP_KEY,
  DEFAULT_SETUP_NAME,
  MAX_NAMED_SETUPS,
  MAX_SETUP_NAME,
  countNamedSetups,
  countSetupUsers,
  deleteNamedSetup,
  getDefaultSetup,
  getNamedSetup,
  isDefaultChoice,
  listNamedSetups,
  resolveNamedSetup,
  saveNamedSetup,
  sessionRouting,
} from './named-setups.js';
import { nameKey } from './store.js';
import { canonicalTimeZone } from './time.js';
import { plainName } from './messages.js';
import { parseChannelLink } from './voice-link.js';

const SNOWFLAKE_RE = /^\d{17,20}$/;
const LANGUAGE_RE = /^[a-z]{2,3}$/;
const MAX_GLOSSARY = 500;
const FIELDS = [
  ['private_channel', 'private_channel_id', 'private channel (transcript)'],
  ['summary_channel', 'summary_channel_id', 'summary channel'],
];

export const ONLY_DISCORD_LOCATION =
  '`recording_setup` only applies when `location` is a Discord voice channel link (`https://discord.com/channels/…`, from "Copy Link" on the voice channel). Leave it out, or set the location to a voice channel link.';

function tidy(text) {
  let out = '';
  for (const ch of String(text ?? '')) out += ch.codePointAt(0) < 32 || ch.codePointAt(0) === 127 ? ' ' : ch;
  return out.replace(/\s+/g, ' ').trim();
}

/** One setup in plain words. `def` is the Default setup, for the fields this one leaves blank. */
export function describeSetup(s, def = null) {
  const isDefault = s.name_key === DEFAULT_SETUP_KEY;
  if (isDefault) {
    return [
      `**${plainName(s.name)}**`,
      "• Nothing is posted in a channel: the transcript file, the summary and its link are sent in a private message to the person who started the recording (for a scheduled meeting: the meeting's creator). They can share them wherever they like.",
    ].join('\n');
  }
  const inherited = (field) => !isDefault && !s[field] && def?.[field];
  const ch = (field, blank) => (s[field] ? `<#${s[field]}>` : inherited(field) ? `<#${def[field]}> (from Default)` : blank);
  return [
    `**${plainName(s.name)}**${s.builtin ? ' (built in: nothing saved yet)' : ''}`,
    `• Transcript file: ${ch('private_channel_id', 'the channel where the recording is started (for a scheduled meeting: the meeting\'s channel)')}`,
    `• Summary and its link: ${ch('summary_channel_id', 'with the transcript')}`,
  ].join('\n');
}

const postingOffNote = (settings) =>
  settings.post ? '' : "\nNote: posting is off for the whole server (`/recording setup name:Default post:True` turns it back on), so no channel gets transcripts or summaries (they go privately to whoever started a recording, or the meeting's creator).";

/** The routing a meeting in `meetingChannelId` would get with this setup, in one short phrase. */
function routeSummary(route) {
  if (route.dmOnly) return "nothing is posted in a channel: the transcript, summary and link are sent privately to the meeting's creator";
  if (!route.post) return "posting is off for the whole server, so nothing is posted in a channel (the results go privately to the meeting's creator)";
  const at = (id) => (id ? `<#${id}>` : 'nowhere');
  const parts = [`transcript → ${at(route.privateChannelId)}`];
  parts.push(route.summaryChannelId !== route.privateChannelId ? `summary → ${at(route.summaryChannelId)}` : 'summary with the transcript');
  return parts.join(', ');
}

/**
 * Checks and describes a meeting's recording setup choice.
 *   location   the meeting's location (after this command's changes)
 *   requested  the setup name typed now or saved on the preset/meeting (undefined/blank = Default)
 *   typed      true when `requested` was typed in this command (then a non-Discord location is an error, not a note)
 *   channelId  the meeting's channel (where a recording's results go when nothing else is set)
 * Returns { ok: true, store, lines } (store: the setup name to save, or null for Default) or { ok: false, message }.
 */
export async function planRecordingSetup(ctx, { location, requested, typed = false, channelId = null }) {
  const { db, guildId, recorder } = ctx;
  const chosen = requested !== undefined && requested !== null && tidy(requested) !== '';
  const link = parseChannelLink(location);
  const lines = [];
  if (!link) {
    if (typed && chosen) return { ok: false, message: ONLY_DISCORD_LOCATION };
    if (chosen && !isDefaultChoice(requested)) {
      lines.push(`Recording setup: not used. **${plainName(tidy(requested))}** only applies when the location is a Discord voice channel link, so this meeting is not recorded.`);
    }
    return { ok: true, store: null, lines };
  }
  if (link.guildId !== guildId) {
    lines.push('Recording: off. The location links to a channel in another server, so this meeting will not be recorded.');
    return { ok: true, store: null, lines };
  }
  const { setup, fallback } = await resolveNamedSetup(db, guildId, requested);
  const store = fallback || isDefaultChoice(requested) ? null : setup.name;
  if (fallback) lines.push(`Warning: there is no recording setup called **${plainName(fallback.requested)}**, so the **${DEFAULT_SETUP_NAME}** setup will be used.`);
  if (!recorder) {
    lines.push('Recording: not available (recording is not set up on this bot).');
  } else {
    const r = sessionRouting(setup);
    const route = resolveRouting({
      settings: await getTranscriptSettings(db, guildId),
      session: { setup_name: r.setupName, start_channel_id: channelId, private_channel_id: r.privateChannelId, summary_channel_id: r.summaryChannelId, link_channel_id: r.linkChannelId, audio_channel_id: r.audioChannelId },
    });
    lines.push(`Recording: starts automatically in <#${link.channelId}> two minutes before the meeting time, with the **${plainName(setup.name)}** recording setup (${routeSummary(route)}).`);
  }
  return { ok: true, store, lines };
}

// ---------- /recording ----------

const onOff = (v) => (v ? 'on' : 'off');

/** The server-wide settings (post, glossary, language, time zone) in plain words. Saving is always on, so it is not a setting. */
export function describeSettings(s) {
  const glossary = String(s.glossary ?? '');
  const lines = [
    `• Post (named setups, whole server): **${onOff(s.post)}**. ${s.post ? 'Named setups post transcripts and summaries in their channels.' : 'Nothing is posted in any channel, whatever a recording setup says.'}`,
    `• Language (whole server): **${s.language || 'en'}**.`,
    `• Time zone (whole server): ${s.timezone ? `**${s.timezone}**` : 'not set (UTC)'}. Recordings show dates and times in the meeting's own zone, else the starter's \`/set-timezone\`, else this one.`,
    `• Glossary (whole server): ${glossary ? (glossary.length > 300 ? `${glossary.slice(0, 297)}...` : glossary) : 'none'}.`,
  ];
  if (!s.post) {
    lines.push(
      "Because posting is off, every recording's transcript file, summary and web link are sent in a private message to the person who " +
        "started the recording (for a scheduled meeting: the meeting's creator).",
    );
  }
  return lines.join('\n');
}

export async function cmdRecording(ctx, sub, o) {
  if (!hasManagePerms(ctx.interaction)) return fail(NEEDS_MANAGE);
  if (sub === 'setup') return cmdRecordingSetup(ctx, o);
  if (sub === 'list') return cmdRecordingList(ctx);
  if (sub === 'delete') return cmdRecordingDelete(ctx, o);
  return fail('Use `/recording setup`, `/recording list` or `/recording delete`.');
}

async function cmdRecordingSetup(ctx, o) {
  const { db, discord, nowSec, userId, guildId } = ctx;
  const typed = tidy(o.name);
  if (!typed) return fail('Give the recording setup a name.');
  if (typed.length > MAX_SETUP_NAME) return fail(`The name is too long (max ${MAX_SETUP_NAME} characters).`);
  if (nameKey(typed) === 'none') return fail('"none" cannot be a setup name. Pick another name.');
  const isDefault = nameKey(typed) === DEFAULT_SETUP_KEY;
  const name = isDefault ? DEFAULT_SETUP_NAME : typed;

  // post, glossary, language and timezone apply to the whole server, so they are only accepted on the Default setup. (Saving is always on.)
  const clearGlossary = o.clear !== undefined && String(o.clear) === 'glossary';
  const clearZone = o.clear !== undefined && String(o.clear) === 'timezone';
  const settingsChanging = o.post !== undefined || o.glossary !== undefined || o.language !== undefined || o.timezone !== undefined || clearGlossary || clearZone;
  if (settingsChanging && !isDefault) {
    return fail('`post`, `glossary`, `language` and `timezone` apply to the whole server, so they are set on the Default setup: `/recording setup name:Default …`. Nothing was saved.');
  }
  if (clearGlossary && o.glossary !== undefined) return fail('Pick either `glossary` or `clear:glossary`, not both.');
  if (clearZone && o.timezone !== undefined) return fail('Pick either `timezone` or `clear:timezone`, not both.');
  const settings = await getTranscriptSettings(db, guildId);
  const language = o.language !== undefined ? String(o.language).trim().toLowerCase() : settings.language;
  if (!LANGUAGE_RE.test(language)) return fail('`language` must be a 2 or 3 letter code such as `en`, `es` or `fr`.');
  const glossary = clearGlossary ? '' : o.glossary !== undefined ? tidy(o.glossary) : settings.glossary;
  if (glossary.length > MAX_GLOSSARY) return fail(`\`glossary\` is too long (max ${MAX_GLOSSARY} characters).`);
  let timezone = clearZone ? null : settings.timezone ?? null;
  if (o.timezone !== undefined) {
    timezone = canonicalTimeZone(String(o.timezone));
    if (!timezone) return fail(`I don't recognise the time zone \`${tidy(o.timezone).slice(0, 64)}\`. Try something like \`Asia/Karachi\` (use the autocomplete list). Nothing was saved.`);
  }
  const nextSettings = {
    save: true,
    post: o.post === undefined ? settings.post : Boolean(o.post),
    glossary,
    language,
    timezone,
  };

  const existing = await getNamedSetup(db, guildId, name);
  const def = await getDefaultSetup(db, guildId);
  const namedChanging = ['private_channel', 'summary_channel'].some((k) => o[k] !== undefined) || (o.clear !== undefined && !clearGlossary && !clearZone);
  if (isDefault && namedChanging) {
    return fail(
      "The Default setup has no channels: it sends the transcript file, the summary and its link privately to the person who started the recording (for a scheduled meeting: the meeting's creator). " +
        'To post in channels, make a named setup (`/recording setup name:<name> private_channel:…`) and pick it for the meeting with `recording_setup:`. Nothing was saved.',
    );
  }
  const settingsText = (s) => (isDefault ? `\n${describeSettings(s)}` : postingOffNote(s));
  if (!namedChanging && !settingsChanging && (existing || isDefault)) {
    return reply(describeSetup(existing ?? def, def) + settingsText(settings) + '\nChange it by adding options to this command.', { ephemeral: true });
  }
  if (!namedChanging && settingsChanging) {
    await saveTranscriptSettings(db, guildId, nextSettings, userId, nowSec);
    return reply(`Saved.\n${describeSetup(def)}\n${describeSettings(nextSettings)}`, { ephemeral: true });
  }
  if (!existing && !isDefault && (await countNamedSetups(db, guildId)) >= MAX_NAMED_SETUPS) {
    return fail(`This server already has ${MAX_NAMED_SETUPS} recording setups. Delete one with \`/recording delete name:\` first.`);
  }

  const next = {
    private_channel_id: existing?.private_channel_id ?? null,
    summary_channel_id: existing?.summary_channel_id ?? null,
    link_channel_id: null, // no longer an option: no "recording is ready" link is posted
    audio: 0, // no longer an option: audio is never posted
  };
  if (o.clear !== undefined && !clearGlossary && !clearZone) {
    const which = String(o.clear);
    const cleared = which === 'all' ? FIELDS : FIELDS.filter(([opt]) => opt === which);
    if (!cleared.length) return fail('`clear` must be private_channel, summary_channel, all, glossary or timezone.');
    for (const [opt, col] of cleared) {
      if (o[opt] !== undefined) return fail(`Pick either \`${opt}\` or \`clear:${which}\`, not both.`);
      next[col] = null;
    }
  }
  const fresh = []; // [option, column, id] for channels that are new or changed: these are checked and get a message
  for (const [opt, col] of FIELDS) {
    if (o[opt] === undefined) continue;
    const id = String(o[opt]);
    if (!SNOWFLAKE_RE.test(id)) return fail('One of the channels is not valid. Pick it from the list Discord shows.');
    if (id !== existing?.[col]) fresh.push([opt, col, id]);
    next[col] = id;
  }

  const save = async (warnings = []) => {
    const r = await saveNamedSetup(
      db,
      { guildId, name, privateChannelId: next.private_channel_id, summaryChannelId: next.summary_channel_id, linkChannelId: next.link_channel_id, audio: next.audio, createdBy: userId },
      nowSec,
    );
    if (settingsChanging) await saveTranscriptSettings(db, guildId, nextSettings, userId, nowSec);
    const saved = { ...next, name, name_key: nameKey(name) };
    const use = isDefault
      ? '`/start-recording` and meetings that pick no recording setup (or one that no longer exists) use this one.'
      : `Pick it for a meeting with \`recording_setup:${name}\` on \`/new-meeting\` (the location must be a Discord voice channel link). With no private channel, the transcript goes to the meeting's channel.`;
    return `${r.updated ? 'Updated' : 'Saved'} the recording setup.\n${describeSetup(saved, isDefault ? null : def)}${warnings.map((w) => `\nWarning: ${w}`).join('')}${settingsText(nextSettings)}\n${use}`;
  };
  if (!fresh.length) return reply(await save(), { ephemeral: true });

  return respondLater(ctx, async () => {
    const got = await Promise.all(fresh.map(([, , id]) => discord.getChannel(id)));
    const problems = fresh.map(([, col, id], i) => channelProblem(id, got[i], { types: TEXT_TYPES, label: 'text channel' }, guildId)).filter(Boolean);
    if (problems.length) return `Nothing was saved.\n${problems.map((p) => `• ${p}`).join('\n')}`;
    const warnings = [];
    fresh.forEach(([opt, , id], i) => {
      if (opt === 'private_channel' && !got[i].channel.hiddenFromEveryone) {
        warnings.push(`<#${id}> does not hide itself from @everyone, so it may not be private. Transcripts will be posted there.`);
      }
    });
    // Prove the bot can post in each new channel. Private first, the most public last: if one fails, nothing is saved.
    const announce = {
      private_channel: [`View Channel, Send Messages, Attach Files and Read Message History`, `Transcripts of meetings that use the **${plainName(name)}** recording setup will be posted in this channel.`],
      summary_channel: ['View Channel and Send Messages', `Summaries of meetings that use the **${plainName(name)}** recording setup will be posted in this channel.`],
    };
    const order = ['private_channel', 'summary_channel'];
    for (const [opt, , id] of [...fresh].sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]))) {
      const [wants, content] = announce[opt];
      const sent = await discord.postMessage(id, { content, allowedMentions: { parse: [] } });
      if (!sent.ok) return `Nothing was saved. I couldn't post in every channel:\n• <#${id}>: I need ${wants}. (Discord said: ${sent.error})`;
    }
    return save(warnings);
  });
}

// Discord rejects messages over 2000 characters: the setups get most of the room, the server settings the rest.
const LIST_SETUPS_BUDGET = 1450;

async function cmdRecordingList(ctx) {
  const { db, guildId } = ctx;
  const all = await listNamedSetups(db, guildId);
  const def = all.find((s) => s.name_key === DEFAULT_SETUP_KEY) ?? (await getDefaultSetup(db, guildId));
  const others = all.filter((s) => s.name_key !== DEFAULT_SETUP_KEY);
  const settings = await getTranscriptSettings(db, guildId);
  const blocks = [describeSetup(def), ...others.map((s) => describeSetup(s, def))];
  const shown = [];
  let used = 0;
  for (const b of blocks) {
    if (used + b.length + 2 > LIST_SETUPS_BUDGET) break;
    shown.push(b);
    used += b.length + 2;
  }
  const more = blocks.length - shown.length;
  const setupsPart =
    `**Recording setups**\n${shown.join('\n\n')}` +
    (more ? `\n…and ${more} more. Use \`/recording setup name:<name>\` to see one.` : '') +
    (others.length ? '' : '\nNo named setups yet: every recording uses the Default. Add one with `/recording setup`.');
  const glossary = settings.glossary ? (settings.glossary.length > 200 ? `${settings.glossary.slice(0, 197)}...` : settings.glossary) : 'none';
  const settingsPart =
    `\n\n**Whole server** (change on \`/recording setup name:Default\`): post **${onOff(settings.post)}**, ` +
    `language **${settings.language}**, glossary: ${glossary}.` +
    '\nAny voice channel the bot may join can be recorded: choose which ones in Discord (the bot\'s **View Channel** and **Connect** permissions).';
  return reply(setupsPart + settingsPart, { ephemeral: true });
}

async function cmdRecordingDelete(ctx, o) {
  const { db, guildId } = ctx;
  const name = tidy(o.name);
  if (!name) return fail('Give the `name` of the recording setup to delete.');
  const s = await getNamedSetup(db, guildId, name);
  if (!s) {
    return fail(isDefaultChoice(name) ? 'The Default setup has nothing saved, so there is nothing to delete.' : `There is no recording setup called **${plainName(name)}**. See \`/recording list\`.`);
  }
  await deleteNamedSetup(db, guildId, s.name);
  if (s.name_key === DEFAULT_SETUP_KEY) {
    return reply('Deleted the saved Default setup. Nothing changes: the Default always sends recordings privately (the server-wide post, glossary, language and time zone are kept).', { ephemeral: true });
  }
  const users = await countSetupUsers(db, guildId, s.name);
  const who = users.meetings || users.presets
    ? ` ${users.meetings} scheduled meeting(s) and ${users.presets} preset(s) still name it: they will use the **Default** setup instead, and each meeting's start message will say so.`
    : '';
  return reply(`Deleted the recording setup **${plainName(s.name)}**.${who}`, { ephemeral: true });
}
