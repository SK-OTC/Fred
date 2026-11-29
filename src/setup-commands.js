// Helpers shared by the /recording commands (src/named-setup-commands.js): the permission message, the text channel types, the
// Discord channel check and the deferred reply. There is no voice channel allowlist any more (it was /recording voice-channel):
// the bot records any voice channel Discord lets it join.
import { MessageFlags, ResponseType } from './discord.js';
import { reply } from './replies.js';

export const TEXT_TYPES = [0, 5]; // text, announcement

export const NEEDS_MANAGE = 'Only people with the Manage Server permission can change recording settings.';

/** Replies at once with a "thinking" placeholder and edits it when `run` finishes (Discord allows 3 seconds to answer). */
export function respondLater(ctx, run) {
  const { defer, discord, interaction } = ctx;
  const { application_id: appId, token } = interaction;
  const priv = (content) => reply(content, { ephemeral: true });
  if (!defer || !appId || !token) return run().then(priv, (e) => priv(`Something went wrong: ${String(e?.message ?? e).slice(0, 200)}`));
  defer(
    (async () => {
      let content;
      try {
        content = await run();
      } catch (e) {
        console.error('recording command failed:', e?.name ?? 'Error');
        content = `Something went wrong: ${String(e?.message ?? e).slice(0, 200)}`;
      }
      const res = await discord.editOriginal(appId, token, { content });
      if (!res.ok) console.error(`recording command: could not edit the reply: ${res.error}`);
    })(),
  );
  return { type: ResponseType.DEFERRED, data: { flags: MessageFlags.EPHEMERAL } };
}

export const channelProblem = (id, got, { types, label }, guildId) => {
  if (!got.ok) {
    return got.status === 403 || got.status === 404
      ? `I can't see <#${id}> (${label}). Give the bot **View Channel** there, then run this again.`
      : `I couldn't check <#${id}> (${got.error}). Please try again in a moment.`;
  }
  if (got.channel.guildId !== guildId) return `<#${id}> is not in this server.`;
  if (!types.includes(got.channel.type)) return `<#${id}> must be a ${label}.`;
  return null;
};

