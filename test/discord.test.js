import test from 'node:test';
import assert from 'node:assert/strict';
import { createDiscordClient, memberCanView, verifyDiscordSignature } from '../src/discord.js';

const hex = (buf) => Buffer.from(buf).toString('hex');

async function makeKeys() {
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const publicKey = hex(await crypto.subtle.exportKey('raw', pair.publicKey));
  const sign = async (timestamp, body) =>
    hex(await crypto.subtle.sign('Ed25519', pair.privateKey, new TextEncoder().encode(timestamp + body)));
  return { publicKey, sign };
}

test('verifyDiscordSignature accepts a valid signature and rejects tampering', async () => {
  const { publicKey, sign } = await makeKeys();
  const timestamp = '1700000000';
  const body = '{"type":1}';
  const signature = await sign(timestamp, body);

  assert.equal(await verifyDiscordSignature({ publicKey, signature, timestamp, body }), true);
  assert.equal(await verifyDiscordSignature({ publicKey, signature, timestamp, body: '{"type":2}' }), false);
  assert.equal(await verifyDiscordSignature({ publicKey, signature, timestamp: '1700000001', body }), false);
});

test('verifyDiscordSignature rejects missing, malformed, or wrong-key inputs without throwing', async () => {
  const { publicKey, sign } = await makeKeys();
  const other = await makeKeys();
  const timestamp = '1700000000';
  const body = 'x';
  const signature = await sign(timestamp, body);

  assert.equal(await verifyDiscordSignature({ publicKey, signature: null, timestamp, body }), false);
  assert.equal(await verifyDiscordSignature({ publicKey, signature: 'zz', timestamp, body }), false);
  assert.equal(await verifyDiscordSignature({ publicKey: 'nothex', signature, timestamp, body }), false);
  assert.equal(await verifyDiscordSignature({ publicKey: other.publicKey, signature, timestamp, body }), false);
});

function fakeFetch(response) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    if (response instanceof Error) throw response;
    return response;
  };
  return { impl, calls };
}

test('postMessage success sends bot auth and the allowed_mentions guard', async () => {
  const f = fakeFetch(new Response('{}', { status: 200 }));
  const client = createDiscordClient({ token: 'T', apiBase: 'http://x/api', fetchImpl: f.impl });
  const r = await client.postMessage('123', { content: 'hi' });
  assert.deepEqual(r, { ok: true });
  assert.equal(f.calls[0].url, 'http://x/api/channels/123/messages');
  assert.equal(f.calls[0].init.headers.Authorization, 'Bot T');
  assert.deepEqual(JSON.parse(f.calls[0].init.body), { content: 'hi', allowed_mentions: { parse: [] } });
});

test('postMessage classifies errors: 429 retryable with retry_after, 403 permanent, 500 and network retryable', async () => {
  const mk = (resp) => createDiscordClient({ token: 'T', fetchImpl: fakeFetch(resp).impl });

  const limited = await mk(new Response(JSON.stringify({ message: 'slow down', retry_after: 2.3 }), { status: 429 })).postMessage('1', { content: 'x' });
  assert.equal(limited.ok, false);
  assert.equal(limited.retryable, true);
  assert.equal(limited.retryAfterSec, 3);

  const denied = await mk(new Response(JSON.stringify({ message: 'Missing Access', code: 50001 }), { status: 403 })).postMessage('1', { content: 'x' });
  assert.equal(denied.retryable, false);
  assert.match(denied.error, /403.*Missing Access.*50001/);

  const down = await mk(new Response('oops', { status: 502 })).postMessage('1', { content: 'x' });
  assert.equal(down.retryable, true);

  const net = await mk(new Error('connection reset')).postMessage('1', { content: 'x' });
  assert.equal(net.retryable, true);
  assert.match(net.error, /connection reset/);
});

test('listVoiceChannels: voice channels only, in Discord list order, with their overwrites; errors are reported, not thrown', async () => {
  const G = '100000000000000001';
  const deny = (bits) => [{ id: G, type: 0, allow: '0', deny: String(bits) }];
  const body = [
    { id: '200000000000000001', type: 4, name: 'Later Category', position: 2 },
    { id: '200000000000000002', type: 4, name: 'First Category', position: 1 },
    { id: '300000000000000001', type: 2, name: 'In Later', position: 0, parent_id: '200000000000000001' },
    { id: '300000000000000002', type: 2, name: 'In First B', position: 5, parent_id: '200000000000000002' },
    { id: '300000000000000003', type: 2, name: 'In First A', position: 1, parent_id: '200000000000000002', permission_overwrites: deny(1 << 10) },
    { id: '300000000000000004', type: 2, name: 'No Category', position: 9 },
    { id: '300000000000000005', type: 0, name: 'text-chat', position: 0 },
    { id: '300000000000000006', type: 2, name: 'Speak Denied Only', position: 0, parent_id: '200000000000000001', permission_overwrites: deny(1 << 21) },
  ];
  const f = fakeFetch(new Response(JSON.stringify(body), { status: 200 }));
  const client = createDiscordClient({ token: 'T', apiBase: 'http://x/api', fetchImpl: f.impl });
  const r = await client.listVoiceChannels(G);
  assert.equal(f.calls[0].url, `http://x/api/guilds/${G}/channels`);
  assert.equal(f.calls[0].init.headers.Authorization, 'Bot T');
  assert.deepEqual(r.ok, true);
  assert.deepEqual(r.channels.map((c) => c.name), ['No Category', 'In First A', 'In First B', 'In Later', 'Speak Denied Only']);
  assert.deepEqual(r.channels[1].overwrites, [{ id: G, type: 0, allow: '0', deny: String(1 << 10) }]);
  assert.deepEqual(r.channels[0].overwrites, []);

  const forbidden = createDiscordClient({ token: 'T', fetchImpl: fakeFetch(new Response('{}', { status: 403 })).impl });
  assert.deepEqual(await forbidden.listVoiceChannels(G), { ok: false, error: 'HTTP 403' });
  const offline = createDiscordClient({ token: 'T', fetchImpl: fakeFetch(new Error('boom')).impl });
  assert.deepEqual(await offline.listVoiceChannels(G), { ok: false, error: 'network error: boom' });
  const garbled = createDiscordClient({ token: 'T', fetchImpl: fakeFetch(new Response('{"not":"a list"}', { status: 200 })).impl });
  assert.deepEqual(await garbled.listVoiceChannels(G), { ok: false, error: 'unreadable answer' });
});

test('listRoles: ids and permissions as strings; errors are reported', async () => {
  const f = fakeFetch(new Response(JSON.stringify([{ id: '1', permissions: '1024', name: '@everyone' }, { id: '2', permissions: '8' }]), { status: 200 }));
  const client = createDiscordClient({ token: 'T', apiBase: 'http://x/api', fetchImpl: f.impl });
  assert.deepEqual(await client.listRoles('1'), { ok: true, roles: [{ id: '1', permissions: '1024' }, { id: '2', permissions: '8' }] });
  assert.equal(f.calls[0].url, 'http://x/api/guilds/1/roles');
  const forbidden = createDiscordClient({ token: 'T', fetchImpl: fakeFetch(new Response('{}', { status: 403 })).impl });
  assert.deepEqual(await forbidden.listRoles('1'), { ok: false, error: 'HTTP 403' });
});

test("memberCanView follows Discord's order: @everyone and role permissions, Administrator, then @everyone, role and member overwrites", () => {
  const G = 'g';
  const VIEW = String(1 << 10);
  const ow = (id, type, allow, deny) => ({ id, type, allow: String(allow), deny: String(deny) });
  const can = (memberRoleIds, roles, overwrites, userId = 'u') => memberCanView({ guildId: G, userId, memberRoleIds, roles, overwrites });
  const everyoneSees = [{ id: G, permissions: VIEW }];
  const everyoneBlind = [{ id: G, permissions: '0' }, { id: 'member', permissions: VIEW }, { id: 'staff', permissions: '0' }];

  assert.equal(can([], everyoneSees, []), true, 'public channel');
  assert.equal(can([], everyoneSees, [ow(G, 0, 0, VIEW)]), false, 'private channel');
  assert.equal(can(['staff'], everyoneSees, [ow(G, 0, 0, VIEW), ow('staff', 0, VIEW, 0)]), true, 'role let back in');
  assert.equal(can([], everyoneBlind, []), false, '@everyone has no View Channel server-wide and no role gives it');
  assert.equal(can(['member'], everyoneBlind, []), true, 'a role gives View Channel server-wide');
  assert.equal(can(['member'], everyoneBlind, [ow('staff', 0, VIEW, 0)]), true);
  assert.equal(can([], everyoneBlind, [ow('staff', 0, VIEW, 0)]), false, 'staff-only channel, not staff');
  assert.equal(can(['member', 'staff'], everyoneBlind, [ow('member', 0, 0, VIEW), ow('staff', 0, VIEW, 0)]), true, 'role allows beat role denies');
  assert.equal(can(['staff'], everyoneSees, [ow(G, 0, 0, VIEW), ow('staff', 0, VIEW, 0), ow('u', 1, 0, VIEW)]), false, 'member overwrite is last');
  assert.equal(can([], everyoneSees, [ow(G, 0, 0, VIEW), ow('u', 1, VIEW, 0)]), true, 'member let in by name');
  assert.equal(can([], [{ id: G, permissions: '0' }, { id: 'admin', permissions: '8' }], [ow(G, 0, 0, VIEW)]), false, 'no admin role');
  assert.equal(can(['admin'], [{ id: G, permissions: '0' }, { id: 'admin', permissions: '8' }], [ow(G, 0, 0, VIEW), ow('admin', 0, 0, VIEW)]), true, 'Administrator ignores overwrites');
  assert.equal(can([], [{ id: G, permissions: 'not a number' }], []), false, 'unreadable counts as cannot see');
});
