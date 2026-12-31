import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';

const require = createRequire(new URL('../apps/api/package.json', import.meta.url));
require('reflect-metadata');
const { FacebookProvider, FacebookFailure } = require('./dist/facebook-provider');
const {
  facebookEvents, validWebhook,
  sealFacebookToken, openFacebookToken, sealFacebookPendingToken, openFacebookPendingToken,
} = require('./dist/facebook-rules');

const pageId = '18234567890123457';
const userId = '12345678901234567';
const recipient = '17891234567788900';
const appId = '123456789098765';
const secret = 'facebook-fixture-secret';
const userToken = 'facebook-long-user-token-fixture';
const pageToken = 'facebook-selected-page-token-fixture';
const scopes = ['pages_show_list', 'pages_manage_metadata', 'pages_messaging'];
const tasks = ['MESSAGING', 'MODERATE'];
const expires = Math.floor(Date.now() / 1000) + 86400 * 60;
const user = { type: 'USER', is_valid: true, user_id: userId, app_id: appId, scopes, expires_at: expires };
const page = { ...user, type: 'PAGE', profile_id: pageId, expires_at: 0 };
const selected = { id: pageId, name: 'Selected Page', tasks, access_token: pageToken };

function configure(t) {
  const values = {
    WEB_ORIGIN: 'https://touchlumo.com',
    META_APP_ID: appId, META_APP_SECRET: secret,
    META_FACEBOOK_CONFIG_ID: '123450987654321', META_GRAPH_API_VERSION: 'v27.0',
  };
  const old = { ...process.env };
  Object.assign(process.env, values);
  t.after(() => {
    for (const key of Object.keys(values)) {
      if (old[key] === undefined) delete process.env[key];
      else process.env[key] = old[key];
    }
  });
  return new FacebookProvider();
}

function mockGraph(t, responses) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    calls.push({ url: new URL(input), ...init });
    const response = responses.shift();
    if (response instanceof Error) throw response;
    if (response instanceof Response) return response;
    return Response.json(response);
  });
  return calls;
}

test('Messenger exchange extends user access, restricts Page choices and resolves only the verified Page token', async t => {
  const provider = configure(t);
  const state = randomBytes(32).toString('hex');
  const login = new URL(provider.authorizationUrl(state));
  assert.equal(login.origin, 'https://www.facebook.com');
  assert.equal(login.pathname, '/v27.0/dialog/oauth');
  assert.equal(login.searchParams.get('state'), state);
  assert.equal(login.searchParams.get('config_id'), process.env.META_FACEBOOK_CONFIG_ID);
  assert.equal(login.searchParams.get('response_type'), 'code');
  assert.equal(login.searchParams.get('redirect_uri'), 'https://touchlumo.com/facebook/callback');
  assert.equal(login.searchParams.has('client_secret'), false);

  // Use unquoted JSON integers to exercise lossless Graph identifiers, including granular targets.
  const targets = new Response(JSON.stringify({
    data: { ...user, granular_scopes: [{ scope: 'pages_messaging', target_ids: [pageId, '1111111', '2222222'] }] },
  }).replace('"' + pageId + '"', pageId));
  const calls = mockGraph(t, [
    { access_token: 'facebook-short-user-token', expires_in: 3600 },
    { access_token: userToken, expires_in: 3600 * 24 * 60 },
    targets,
    {
      data: [
        { id: '1111111', name: 'No messages', tasks: ['MODERATE'] },
        { id: '2222222', name: 'No moderation', tasks: ['MESSAGING'] },
        { id: '3333333', name: 'Outside granular grant', tasks },
      ],
      paging: { next: 'https://untrusted.invalid/next', cursors: { after: 'cursor+/=' } },
    },
    { data: [selected, selected] },
    { data: user },
    { data: [{ ...selected, tasks: ['PROFILE_PLUS_MESSAGING', 'PROFILE_PLUS_MODERATE'] }] },
    { data: page },
  ]);
  const grant = await provider.exchange('fixture-code');
  assert.deepEqual(grant, {
    token: userToken, user_id: userId, expires_at: new Date(expires * 1000).toISOString(),
    pages: [{ id: pageId, name: selected.name }],
  });
  assert.deepEqual(await provider.selectPage(grant.token, pageId, grant.user_id), {
    id: pageId, name: selected.name, token: pageToken, expires_at: null,
  });
  assert.equal(calls.length, 8);
  assert.equal(calls[0].url.searchParams.get('redirect_uri'), login.searchParams.get('redirect_uri'));
  assert.equal(calls[1].url.searchParams.get('grant_type'), 'fb_exchange_token');
  assert.equal(calls[1].url.searchParams.get('fb_exchange_token'), 'facebook-short-user-token');
  assert.equal(calls[3].url.searchParams.get('fields'), 'id,name,tasks');
  assert.equal(calls[4].url.searchParams.get('after'), 'cursor+/=');
  assert.equal(calls[6].url.searchParams.get('fields'), 'id,name,tasks,access_token');
  assert.equal(calls[7].url.searchParams.get('input_token'), pageToken);
  for (const call of calls) {
    assert.equal(call.url.origin, 'https://graph.facebook.com');
    assert.equal(call.redirect, 'error');
    assert.equal(call.method, 'GET');
    if (!call.headers.Authorization) continue;
    const token = call.headers.Authorization.slice('Bearer '.length);
    const proof = createHmac('sha256', secret).update(token).digest('hex');
    assert.equal(call.url.searchParams.get('appsecret_proof'), proof);
  }
});

test('Messenger rejects a changed owner, missing permissions, invalid expiry, or a token for a different Page', async t => {
  const provider = configure(t);
  const invalidGrants = [
    { ...user, app_id: '928371218' }, { ...user, type: 'SYSTEM_USER' }, { ...user, is_valid: false },
    { ...user, user_id: '9876543210' }, { ...user, scopes: ['pages_show_list', 'pages_messaging'] },
    { ...user, expires_at: 1 }, { ...user, data_access_expires_at: 1 },
  ];
  const calls = mockGraph(t, [
    ...invalidGrants.map(data => ({ data })),
    { data: user }, { data: [{ ...selected, tasks: ['ADVERTISE'] }] },
    { data: user }, { data: [selected] }, { data: { ...page, profile_id: '123456' } },
    { data: user }, { data: [selected] }, { data: { ...page, user_id: '234567' } },
  ]);
  for (let attempt = 0; attempt < invalidGrants.length + 3; attempt++) {
    await assert.rejects(provider.selectPage(userToken, pageId, userId), error => error.getStatus() === 400);
  }
  assert.equal(calls.length, invalidGrants.length + 8);
  assert.ok(calls.every(call => call.method === 'GET'));
  process.env.WEB_ORIGIN = 'https://touchlumo.com/redirect';
  assert.equal(provider.configured(), false);
  assert.throws(() => provider.authorizationUrl('state'), error => error.getStatus() === 503);
});

test('Messenger subscribes to received messages only and sends a single Page-scoped response', async t => {
  const provider = configure(t);
  const calls = mockGraph(t, [{ success: true }, { recipient_id: recipient, message_id: 'm_123' }]);
  await provider.subscribe(pageToken, pageId);
  assert.equal(await provider.send(pageToken, pageId, recipient, 'Hello'), 'm_123');
  assert.equal(calls[0].url.pathname, '/v27.0/' + pageId + '/subscribed_apps');
  assert.deepEqual(JSON.parse(calls[0].body), { subscribed_fields: 'messages' });
  assert.equal(calls[1].url.pathname, '/v27.0/' + pageId + '/messages');
  assert.deepEqual(JSON.parse(calls[1].body), {
    messaging_type: 'RESPONSE', recipient: { id: recipient }, message: { text: 'Hello' },
  });
  assert.ok(calls.every(call => call.method === 'POST' && call.headers.Authorization === 'Bearer ' + pageToken));
  await assert.rejects(provider.send(pageToken, pageId, pageId, 'Self'), FacebookFailure);
  await assert.rejects(provider.send(pageToken, pageId, recipient, 'x'.repeat(2001)), FacebookFailure);
  assert.equal(calls.length, 2);
});

test('Messenger resolves only the sender of the exact inbound message received by this Page', async t => {
  const provider = configure(t);
  const mid = 'm_inbound-1+=';
  const inbound = { id: mid, from: { id: recipient, name: '  Jose\u0301 García  ' }, to: { data: [{ id: pageId }] } };
  const unquoted = new Response(JSON.stringify(inbound).replaceAll('"' + recipient + '"', recipient)
    .replaceAll('"' + pageId + '"', pageId));
  const invalid = [
    { ...inbound, id: 'm_other' }, { ...inbound, from: { id: userId, name: 'Wrong person' } },
    { ...inbound, to: { data: [{ id: userId }] } }, { ...inbound, to: null },
    { ...inbound, to: { data: [{ id: pageId }, { id: userId }] } }, { ...inbound, from: null },
    ...[undefined, null, 42, '', '   ', 'x'.repeat(301), 'Bad\u0000name', 'foo\u202ebar', pageToken, recipient]
      .map(name => ({ ...inbound, from: { id: recipient, name } })),
  ];
  const calls = mockGraph(t, [unquoted, ...invalid, Response.json({error: {message: pageToken}}, {status: 403})]);
  const resolve = (id = mid, sender = recipient) => provider.senderName(pageToken, pageId, sender, id, Date.now() + 5000);
  for (const id of ['.', '..', '/me', '../me', 'm?fields=email', 'bad#path', 'x'.repeat(1001)]) {
    assert.equal(await resolve(id), null);
  }
  assert.equal(await resolve(mid, pageId), null);
  assert.equal(calls.length, 0);
  assert.equal(await resolve(), 'José García');
  for (let i = 0; i < invalid.length; i++) assert.equal(await resolve(), null);
  await assert.rejects(resolve(), error => error instanceof FacebookFailure && !error.message.includes(pageToken));
  for (const {url, headers, redirect, method} of calls) {
    assert.equal(url.origin, 'https://graph.facebook.com');
    assert.equal(url.pathname, '/v27.0/' + encodeURIComponent(mid));
    assert.equal(url.searchParams.get('fields'), 'id,from{id,name},to{id}');
    assert.equal(url.searchParams.get('appsecret_proof'), createHmac('sha256', secret).update(pageToken).digest('hex'));
    assert.ok(!url.href.includes(pageToken));
    assert.equal(headers.Authorization, 'Bearer ' + pageToken);
    assert.equal(redirect, 'error');
    assert.equal(method, 'GET');
  }
});

test('Messenger sanitizes failures and treats missing or mismatched send receipts as uncertain', async t => {
  const provider = configure(t);
  const calls = mockGraph(t, [
    Response.json({ error: { code: 190, message: pageToken } }, { status: 400 }),
    new Error('Request failed: ' + pageToken),
    { recipient_id: recipient },
    { recipient_id: '555555', message_id: 'm_wrong' },
    new Response('x'.repeat(1_048_577)),
  ]);
  for (let attempt = 0; attempt < 5; attempt++) {
    await assert.rejects(provider.send(pageToken, pageId, recipient, 'Hello'), error => {
      assert.ok(error instanceof FacebookFailure);
      assert.equal(error.code, attempt === 0 ? 190 : 0);
      assert.equal(error.uncertain, attempt !== 0);
      assert.equal(error.message.includes(pageToken), false);
      return true;
    });
  }
  assert.equal(calls.length, 5);
});

test('Messenger Page and pending credentials cannot be replayed across apps, workspaces or selections', t => {
  configure(t);
  const workspace = randomUUID();
  const key = randomBytes(32);
  const selection = randomUUID();
  const stored = sealFacebookToken(pageToken, key, workspace, pageId);
  const pending = sealFacebookPendingToken(userToken, key, workspace, selection);
  assert.equal(openFacebookToken(stored, key, workspace, pageId), pageToken);
  assert.equal(openFacebookPendingToken(pending, key, workspace, selection), userToken);
  assert.throws(() => openFacebookPendingToken(pending, key, workspace, randomUUID()));
  assert.throws(() => openFacebookToken(stored, key, randomUUID(), pageId));
  assert.throws(() => openFacebookToken(pending, key, workspace, selection));
  process.env.META_APP_ID = '9876543212345';
  assert.throws(() => openFacebookToken(stored, key, workspace, pageId));
});

test('Page webhooks require the signed recipient, ignore echoes and avoid leaking unsupported attachment URLs', () => {
  const timestamp = Date.now() - 5000;
  const event = { sender: { id: recipient }, recipient: { id: pageId }, timestamp, message: { mid: 'm_1', text: 'Hello' } };
  const payload = { object: 'page', entry: [{ id: pageId, messaging: [
    event, { ...event, message: { mid: 'm_echo', is_echo: true } },
    { sender: { id: pageId }, recipient: { id: recipient }, message: { mid: 'm_out' } },
    { read: { watermark: timestamp } },
  ] }] };
  const raw = Buffer.from(JSON.stringify(payload));
  const signature = 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex');
  assert.equal(validWebhook(raw, signature, secret), true);
  assert.equal(validWebhook(Buffer.from('{}'), signature, secret), false);
  assert.deepEqual(facebookEvents(payload), [{
    event: 'message', page_id: pageId, from: recipient, id: 'm_1', timestamp: new Date(timestamp).toISOString(),
    kind: 'text', body: 'Hello',
  }]);
  assert.deepEqual(facebookEvents({ ...payload, object: 'instagram' }), []);
  const attachment = { ...event, message: { mid: 'm_2', attachments: [{ payload: { url: 'https://private.invalid/media' } }] } };
  const [normalized] = facebookEvents({ object: 'page', entry: [{ id: pageId, changes: [{ field: 'messages', value: attachment }] }] });
  assert.equal(normalized.kind, 'unsupported');
  assert.equal(normalized.body.includes('private.invalid'), false);
  for (const changed of [{ recipient: { id: '9999999' } }, { timestamp: timestamp + 86400000 }, { message: { text: 'No MID' } }]) {
    assert.throws(() => facebookEvents({ object: 'page', entry: [{ id: pageId, messaging: [{ ...event, ...changed }] }] }));
  }
});
