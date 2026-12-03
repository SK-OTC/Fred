// Discord plumbing: request signature verification and the REST client used to post messages.

export const InteractionType = { PING: 1, APPLICATION_COMMAND: 2, MESSAGE_COMPONENT: 3, AUTOCOMPLETE: 4 };
// UPDATE_MESSAGE / DEFERRED_UPDATE answer a button click by changing the message the button is on.
export const ResponseType = { PONG: 1, MESSAGE: 4, DEFERRED: 5, DEFERRED_UPDATE: 6, UPDATE_MESSAGE: 7, AUTOCOMPLETE: 8 };
export const ComponentType = { ACTION_ROW: 1, BUTTON: 2 };
export const ButtonStyle = { PRIMARY: 1, SECONDARY: 2, DANGER: 4, LINK: 5 };
export const MessageFlags = { EPHEMERAL: 64 };
const VIEW_CHANNEL = 1n << 10n; // Discord permission bit

function hexToBytes(hex) {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(hex)) {
    throw new Error('invalid hex');
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

// Node and recent workerd accept "Ed25519"; older workerd uses the "NODE-ED25519" name.
const ED25519_VARIANTS = [{ name: 'Ed25519' }, { name: 'NODE-ED25519', namedCurve: 'NODE-ED25519' }];
const keyCache = new Map();

async function importPublicKey(publicKeyHex) {
  const cached = keyCache.get(publicKeyHex);
  if (cached) return cached;
  const raw = hexToBytes(publicKeyHex);
  for (const alg of ED25519_VARIANTS) {
    try {
      const key = await crypto.subtle.importKey('raw', raw, alg, false, ['verify']);
      const entry = { key, algName: alg.name };
      keyCache.set(publicKeyHex, entry);
      return entry;
    } catch {
      // try the next variant
    }
  }
  throw new Error('Ed25519 is not supported by this runtime');
}

/** Verifies Discord's Ed25519 signature over `timestamp + body`. Never throws. */
export async function verifyDiscordSignature({ publicKey, signature, timestamp, body }) {
  if (!publicKey || !signature || !timestamp) return false;
  try {
    const { key, algName } = await importPublicKey(publicKey);
    const message = new TextEncoder().encode(timestamp + body);
    return await crypto.subtle.verify(algName, key, hexToBytes(signature), message);
  } catch {
    return false;
  }
}

/**
 * Minimal Discord REST client. Every function never throws; each returns:
 *   { ok: true }
 *   { ok: false, retryable, retryAfterSec?, status?, error }
 * postMessage posts as the bot. sendFollowup and editOriginal use an interaction token (valid for
 * 15 minutes after the command) and need no bot header.
 */
export function createDiscordClient({ token, apiBase = 'https://discord.com/api/v10', fetchImpl }) {
  const doFetch = fetchImpl ?? ((...args) => fetch(...args));

  async function send(method, url, payload, { asBot }) {
    const headers = { 'Content-Type': 'application/json', 'User-Agent': 'DiscordBot (meeting-time-bot, 1.0.0)' };
    if (asBot) headers.Authorization = `Bot ${token}`;
    let res;
    try {
      res = await doFetch(url, { method, headers, body: JSON.stringify(payload) });
    } catch (e) {
      return { ok: false, retryable: true, error: `network error: ${e?.message ?? e}` };
    }
    if (res.ok) return { ok: true };

    let body = null;
    try {
      body = await res.json();
    } catch {
      // non-JSON error body
    }
    const status = res.status;
    const detail = body?.message ? `${body.message}${body.code ? ` (code ${body.code})` : ''}` : 'no details';
    const result = {
      ok: false,
      status,
      retryable: status === 429 || status >= 500,
      error: `HTTP ${status}: ${detail}`,
    };
    if (status === 429) {
      const fromBody = Number(body?.retry_after);
      const fromHeader = Number(res.headers.get('retry-after'));
      result.retryAfterSec = Math.ceil(
        Number.isFinite(fromBody) && fromBody > 0 ? fromBody : Number.isFinite(fromHeader) && fromHeader > 0 ? fromHeader : 5,
      );
    }
    return result;
  }

  const postMessage = (channelId, { content, allowedMentions }) =>
    send('POST', `${apiBase}/channels/${channelId}/messages`, { content, allowed_mentions: allowedMentions ?? { parse: [] } }, { asBot: true });

  /** A message only the person who ran the command can see. */
  const sendFollowup = (appId, interactionToken, { content }) =>
    send(
      'POST',
      `${apiBase}/webhooks/${appId}/${interactionToken}`,
      { content, flags: MessageFlags.EPHEMERAL, allowed_mentions: { parse: [] } },
      { asBot: false },
    );

  /**
   * Replaces the "thinking..." placeholder of a deferred reply (or, after a button click, the message the button is on).
   * `components` is only sent when given: an empty array removes the buttons, leaving it out keeps them.
   */
  const editOriginal = (appId, interactionToken, { content, components }) =>
    send(
      'PATCH',
      `${apiBase}/webhooks/${appId}/${interactionToken}/messages/@original`,
      { content, allowed_mentions: { parse: [] }, ...(components ? { components } : {}) },
      { asBot: false },
    );

  /** Which voice channel a member is in right now: { ok: true, channelId } (null when in none) or { ok: false, error }. */
  async function getVoiceChannelOf(guildId, userId) {
    let res;
    try {
      res = await doFetch(`${apiBase}/guilds/${guildId}/voice-states/${userId}`, {
        headers: { Authorization: `Bot ${token}`, 'User-Agent': 'DiscordBot (meeting-time-bot, 1.0.0)' },
      });
    } catch (e) {
      return { ok: false, error: `network error: ${e?.message ?? e}` };
    }
    if (res.status === 404) return { ok: true, channelId: null }; // "Unknown Voice State": not in a voice channel
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    try {
      return { ok: true, channelId: (await res.json())?.channel_id ?? null };
    } catch {
      return { ok: false, error: 'unreadable answer' };
    }
  }

  /**
   * Basic facts about a channel the bot can see: { ok: true, channel: { id, type, guildId, name, hiddenFromEveryone } } or
   * { ok: false, status?, error }. `hiddenFromEveryone` is true when the channel's own permissions deny View Channel to @everyone
   * (the usual way a channel is made private). It is a hint for a warning, not proof: roles can still open it to many people.
   */
  async function getChannel(channelId) {
    let res;
    try {
      res = await doFetch(`${apiBase}/channels/${channelId}`, {
        headers: { Authorization: `Bot ${token}`, 'User-Agent': 'DiscordBot (meeting-time-bot, 1.0.0)' },
      });
    } catch (e) {
      return { ok: false, error: `network error: ${e?.message ?? e}` };
    }
    if (!res.ok) return { ok: false, status: res.status, error: `HTTP ${res.status}` };
    try {
      const c = await res.json();
      const everyone = (Array.isArray(c.permission_overwrites) ? c.permission_overwrites : []).find((o) => String(o?.id) === String(c.guild_id) && Number(o?.type) === 0);
      let hiddenFromEveryone = false;
      try {
        hiddenFromEveryone = Boolean(everyone) && (BigInt(everyone.deny ?? '0') & VIEW_CHANNEL) !== 0n;
      } catch {
        hiddenFromEveryone = false;
      }
      return { ok: true, channel: { id: String(c.id), type: c.type, guildId: c.guild_id ? String(c.guild_id) : null, name: String(c.name ?? ''), hiddenFromEveryone } };
    } catch {
      return { ok: false, error: 'unreadable answer' };
    }
  }

  /**
   * The server's voice channels, in the order Discord's channel list shows them (channels outside a category first, then by
   * category, then by position inside it): { ok: true, channels: [{ id, name, overwrites }] } or { ok: false, error }. Discord
   * leaves out channels the bot cannot view, which the bot could not record anyway. `overwrites` are the channel's own permission
   * overwrites ({ id, type, allow, deny }), for memberCanView.
   */
  async function listVoiceChannels(guildId) {
    const got = await getJson(`${apiBase}/guilds/${guildId}/channels`);
    if (!got.ok) return got;
    const list = got.body;
    if (!Array.isArray(list)) return { ok: false, error: 'unreadable answer' };
    const categoryPos = new Map(list.filter((c) => c && Number(c.type) === 4).map((c) => [String(c.id), Number(c.position) || 0]));
    const rank = (c) => (c.parent_id && categoryPos.has(String(c.parent_id)) ? categoryPos.get(String(c.parent_id)) : -1);
    const channels = list
      .filter((c) => c && Number(c.type) === 2 && /^\d+$/.test(String(c.id)))
      .sort((a, b) => rank(a) - rank(b) || (Number(a.position) || 0) - (Number(b.position) || 0))
      .map((c) => ({
        id: String(c.id),
        name: String(c.name ?? ''),
        overwrites: (Array.isArray(c.permission_overwrites) ? c.permission_overwrites : []).map((o) => ({
          id: String(o?.id),
          type: Number(o?.type),
          allow: String(o?.allow ?? '0'),
          deny: String(o?.deny ?? '0'),
        })),
      }));
    return { ok: true, channels };
  }

  /** The server's roles and their server-wide permissions: { ok: true, roles: [{ id, permissions }] } or { ok: false, error }. */
  async function listRoles(guildId) {
    const got = await getJson(`${apiBase}/guilds/${guildId}/roles`);
    if (!got.ok) return got;
    if (!Array.isArray(got.body)) return { ok: false, error: 'unreadable answer' };
    return { ok: true, roles: got.body.filter(Boolean).map((r) => ({ id: String(r.id), permissions: String(r.permissions ?? '0') })) };
  }

  async function getJson(url) {
    let res;
    try {
      res = await doFetch(url, { headers: { Authorization: `Bot ${token}`, 'User-Agent': 'DiscordBot (meeting-time-bot, 1.0.0)' } });
    } catch (e) {
      return { ok: false, error: `network error: ${e?.message ?? e}` };
    }
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    try {
      return { ok: true, body: await res.json() };
    } catch {
      return { ok: false, error: 'unreadable answer' };
    }
  }

  /** A private message from the bot to one person (opens the DM channel first). Fails if they have DMs from this server closed. */
  async function sendDirectMessage(userId, { content }) {
    let res;
    try {
      res = await doFetch(`${apiBase}/users/@me/channels`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'DiscordBot (meeting-time-bot, 1.0.0)', Authorization: `Bot ${token}` },
        body: JSON.stringify({ recipient_id: userId }),
      });
    } catch (e) {
      return { ok: false, retryable: true, error: `network error: ${e?.message ?? e}` };
    }
    if (!res.ok) return { ok: false, retryable: res.status === 429 || res.status >= 500, status: res.status, error: `HTTP ${res.status}` };
    let channelId;
    try {
      channelId = String((await res.json())?.id ?? '');
    } catch {
      channelId = '';
    }
    if (!/^\d+$/.test(channelId)) return { ok: false, retryable: false, error: 'unreadable answer' };
    return postMessage(channelId, { content });
  }

  return { postMessage, sendFollowup, editOriginal, sendDirectMessage, getVoiceChannelOf, getChannel, listVoiceChannels, listRoles };
}

const ADMINISTRATOR = 1n << 3n; // Discord permission bit

/**
 * Whether a member can see a channel (View Channel), worked out the way Discord's permissions guide describes: the @everyone
 * role's permissions plus those of the member's roles; Administrator sees everything; then the channel's @everyone overwrite,
 * then the overwrites of the member's roles (denies, then allows), then the member's own overwrite. The server owner, who
 * sees everything, is not known here, so an owner without Administrator may be told no: the safe direction.
 * Anything unreadable counts as "cannot see".
 */
export function memberCanView({ guildId, userId, memberRoleIds = [], roles = [], overwrites = [] }) {
  try {
    const perms = new Map(roles.map((r) => [String(r.id), BigInt(r.permissions)]));
    const mine = new Set(memberRoleIds.map(String));
    let p = perms.get(String(guildId)) ?? 0n;
    for (const id of mine) p |= perms.get(id) ?? 0n;
    if (p & ADMINISTRATOR) return true;
    const everyone = overwrites.find((o) => o.type === 0 && o.id === String(guildId));
    if (everyone) p = (p & ~BigInt(everyone.deny)) | BigInt(everyone.allow);
    let allow = 0n;
    let deny = 0n;
    for (const o of overwrites) {
      if (o.type === 0 && o.id !== String(guildId) && mine.has(o.id)) {
        allow |= BigInt(o.allow);
        deny |= BigInt(o.deny);
      }
    }
    p = (p & ~deny) | allow;
    const own = overwrites.find((o) => o.type === 1 && o.id === String(userId));
    if (own) p = (p & ~BigInt(own.deny)) | BigInt(own.allow);
    return (p & VIEW_CHANNEL) !== 0n;
  } catch {
    return false;
  }
}
