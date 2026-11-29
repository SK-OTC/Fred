// /start-recording and /stop-recording. Starting asks GitHub to run the recorder (the Worker cannot hold a voice
// connection itself); stopping sets the flag the recorder checks every 15 seconds, so it leaves, then transcribes.
import { MessageFlags, ResponseType } from './discord.js';
import { canManageOwner, fail, reply } from './replies.js';
import { endSession, failStaleSessions, findLiveSessions, getTranscriptSettings, requestStop, resolveRouting } from './recording-store.js';
import { resolveNamedSetup, sessionRouting } from './named-setups.js';
import { launchSession, openSession } from './recording-start.js';

const SNOWFLAKE_RE = /^\d{17,20}$/;
const VOICE = 2; // a normal voice channel (the recorder cannot record a stage channel)

export const RECORDING_NOT_ENABLED =
  'Recording is not set up on this bot yet. The bot owner needs to set the `GITHUB_DISPATCH_TOKEN` secret and `GITHUB_REPO` on the Worker (see the README).';

const stillLive = (live) => live.map((s) => `<#${s.voice_channel_id}>`).join(', ');

export async function cmdStartRecording(ctx, o) {
  const { db, nowSec, userId, guildId, discord, recorder, defer, interaction } = ctx;
  if (!recorder) return fail(RECORDING_NOT_ENABLED);

  let channelId = o.channel ? String(o.channel) : null;
  if (!channelId) {
    const where = await discord.getVoiceChannelOf(guildId, userId);
    if (!where.ok) {
      return fail(`I couldn't check which voice channel you are in (${where.error}). Pick the channel with the \`channel\` option.`);
    }
    if (!where.channelId) return fail('Join the voice channel you want recorded first, or pick it with the `channel` option.');
    channelId = where.channelId;
  }
  if (!SNOWFLAKE_RE.test(channelId)) return fail('That does not look like a voice channel. Pick one with the `channel` option.');

  // Any voice channel may be recorded: there is no allowlist. Which channels the bot can join is set in Discord itself (its View
  // Channel and Connect permissions). Here Discord is only asked that this is a voice channel in this server that the bot can see;
  // whether it may Connect, or the channel is full, the recorder finds out when it joins (the session then ends as failed).
  const got = await discord.getChannel(channelId);
  if (!got.ok) {
    return fail(
      got.status === 403 || got.status === 404
        ? `I can't see <#${channelId}>. To let me record there, give the bot **View Channel** and **Connect** in that voice channel.`
        : `I couldn't check <#${channelId}> with Discord (${got.error}). Please try again in a moment.`,
    );
  }
  if (got.channel.guildId !== guildId) return fail(`<#${channelId}> is not in this server.`);
  if (got.channel.type !== VOICE) return fail(`<#${channelId}> is not a voice channel. Pick a voice channel with the \`channel\` option.`);

  // A recording started by hand is not a meeting, so it always uses the Default setup: the transcript file, summary and link are
  // sent privately to the person who typed this command, nothing is posted in a channel (see resolveRouting).
  const { setup: named } = await resolveNamedSetup(db, guildId, null);
  const routing = sessionRouting(named);
  const made = await openSession(db, { channelId, guildId, startedBy: userId, startChannelId: interaction.channel_id ?? null, routing }, nowSec);
  if (made.conflict) {
    return fail(`<#${channelId}> is already being recorded. End that recording with \`/stop-recording\` first.`);
  }
  const id = made.id;
  const settings = await getTranscriptSettings(db, guildId);
  const route = resolveRouting({
    settings,
    session: { setup_name: routing.setupName, start_channel_id: interaction.channel_id ?? null, private_channel_id: routing.privateChannelId, summary_channel_id: routing.summaryChannelId, link_channel_id: routing.linkChannelId, audio_channel_id: routing.audioChannelId },
  });
  const here = (cid) => (cid ? `<#${cid}>` : 'this channel');
  const whereResults = !route.post
    ? 'Nothing is posted in a channel: the transcript file, the summary and its link are sent to you in a private message (you can share them wherever you like)'
    : route.summaryChannelId && route.summaryChannelId !== route.privateChannelId
      ? `The transcript goes to ${here(route.privateChannelId)} and the summary to ${here(route.summaryChannelId)}`
      : `The transcript and summary go to ${here(route.privateChannelId)}`;

  const run = async () => {
    const r = await launchSession(db, recorder, { id, channelId }, nowSec);
    if (!r.ok) return `I couldn't start the recording: ${r.error}.`;
    return (
      `Starting a recording of <#${channelId}>. The bot should join within about a minute (GitHub has to start a machine), ` +
      'rename itself `[REC] …` and post a notice in the channel. Once it is in, talk as usual. ' +
      'It leaves when everyone has left, after a long silence, at the time limit, or when you run `/stop-recording`. ' +
      `${whereResults.replace(/\.$/, '')} a few minutes after it leaves.`
    );
  };

  const { application_id: appId, token } = interaction;
  const priv = (content) => reply(content, { ephemeral: true });
  if (!defer || !appId || !token) return priv(await run().catch((e) => `I couldn't start the recording: ${e?.message ?? e}`));
  defer(
    (async () => {
      let content;
      try {
        content = await run();
      } catch (e) {
        console.error('start-recording failed:', e?.stack ?? e);
        await endSession(db, id, 'failed', 'internal error while starting', nowSec).catch(() => {});
        content = `I couldn't start the recording: unexpected error (${String(e?.message ?? e).slice(0, 200)}).`;
      }
      const res = await discord.editOriginal(appId, token, { content });
      if (!res.ok) console.error(`start-recording: could not edit the reply: ${res.error}`);
    })(),
  );
  return { type: ResponseType.DEFERRED, data: { flags: MessageFlags.EPHEMERAL } };
}

export async function cmdStopRecording(ctx, o) {
  const { db, nowSec, userId, guildId, interaction } = ctx;
  await failStaleSessions(db, guildId, nowSec);
  const channelId = o.channel ? String(o.channel) : null;
  const live = await findLiveSessions(db, guildId, channelId);
  if (!live.length) return fail(channelId ? `Nothing is being recorded in <#${channelId}>.` : 'No recording is running in this server.');
  if (live.length > 1) return fail(`More than one recording is running (${stillLive(live)}). Say which one with the \`channel\` option.`);

  const session = live[0];
  if (!canManageOwner(interaction, session.started_by, userId)) {
    return fail('Only the person who started this recording, or someone with Manage Server, can stop it.');
  }
  const here = `<#${session.voice_channel_id}>`;

  if (o.force) {
    await endSession(db, session.id, 'failed', 'ended by hand with force', nowSec);
    return reply(
      `Cleared the recording of ${here} so it can be started again. If the bot is still in the call, it will stop by itself at its time limit. ` +
        'Use `force` only when the recording is stuck.',
      { ephemeral: true },
    );
  }
  if (session.stop_flag === 1) {
    return reply(
      `${here} is already being stopped. The bot leaves within about 15 seconds, then transcribes (a few minutes). ` +
        'If the bot is still in the call after several minutes, run `/stop-recording force:True` to clear it.',
      { ephemeral: true },
    );
  }
  await requestStop(db, session.id, nowSec);
  const starting = session.status === 'starting';
  return reply(
    `Recording of ${here} is being stopped by <@${userId}>. ` +
      (starting
        ? 'The bot had not joined yet, so it will leave as soon as it does.'
        : 'The bot leaves within about 15 seconds, then the transcript and summary are posted to the team channel after a few minutes.'),
  );
}
