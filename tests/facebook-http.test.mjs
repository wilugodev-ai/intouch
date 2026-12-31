import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(new URL('../apps/api/package.json', import.meta.url));
require('reflect-metadata');
const { Module, BadRequestException, UnauthorizedException, ServiceUnavailableException } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { Database } = require('./dist/database');
const { FacebookController, FacebookWebhookController } = require('./dist/facebook');
const { FacebookStore } = require('./dist/facebook-store');
const { FacebookProvider, FacebookFailure } = require('./dist/facebook-provider');
const { openFacebookPendingToken, openFacebookToken, stateHash } = require('./dist/facebook-rules');

const workspace = randomUUID();
const thread = randomUUID();
const connection = randomUUID();
const pageId = '101234567898765';
const recipient = '102345678987654';
const providerUser = '103456789876543';
const userToken = 'private-user-grant-fixture';
const pageToken = 'private-page-grant-fixture';
const base = '/v1/facebook/' + workspace;
const webhook = '/v1/meta/facebook';
const messages = base + '/conversations/' + thread + '/messages';

// Keep the actual controller, role checks, encryption, request parsing and signature verification.
// Only the external Graph operations, database queries and RPC transport use local fixtures.
async function fixture(t) {
  const environment = {
    META_APP_ID: '123456789123456',
    META_APP_SECRET: 'messenger-http-fixture',
    META_GRAPH_API_VERSION: 'v27.0',
    META_FACEBOOK_CONFIG_ID: '123456789654321',
    WEB_ORIGIN: 'https://touchlumo.com',
    FACEBOOK_WEBHOOK_VERIFY_TOKEN: 'verify-fixture',
    FACEBOOK_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    SUPABASE_FACEBOOK_SECRET_KEY: 'local-fixture',
  };
  const old = { ...process.env };
  Object.assign(process.env, environment);
  t.after(() => {
    for (const key of Object.keys(environment)) {
      if (old[key] === undefined) delete process.env[key];
      else process.env[key] = old[key];
    }
  });

  const owner = randomUUID();
  const members = { owner, member: randomUUID(), viewer: randomUUID(), outsider: randomUUID() };
  const db = new Database();
  const store = new FacebookStore(db);
  const provider = new FacebookProvider();
  const actions = [];
  const sent = new Map();
  const state = { actions, provider, store, owner };
  db.authenticated = async auth => {
    const role = auth?.slice('Bearer '.length);
    if (!Object.hasOwn(members, role)) throw new UnauthorizedException();
    const user = { id: members[role] };
    const client = {
      from(table) {
        const filters = {};
        return {
          select() { return this; },
          order() { return this; },
          eq(key, value) { filters[key] = value; return this; },
          maybeSingle() {
            assert.equal(table, 'workspace_members');
            assert.equal(filters.user_id, user.id);
            const allowed = filters.workspace_id.toLowerCase() === workspace && role !== 'outsider';
            return { data: allowed ? { role } : null, error: null };
          },
          limit() {
            assert.equal(table, 'channel_connections');
            assert.equal(filters.channel, 'Facebook');
            assert.equal(filters.workspace_id, workspace);
            return { data: state.connection ? [state.connection] : [], error: null };
          },
        };
      },
    };
    return { user, client };
  };
  store.server = async (action, payload = {}) => {
    actions.push({ action, payload });
    if (state.failOperation === action) throw new ServiceUnavailableException();
    switch (action) {
      case 'health': return { ready: true };
      case 'begin':
        state.attempt = payload;
        return true;
      case 'consume':
        if (payload.state_hash !== state.attempt?.state_hash) throw new BadRequestException();
        state.attempt = null;
        return true;
      case 'prepare':
        state.pending = payload;
        return { selection_expires_at: new Date(Date.now() + 120_000).toISOString() };
      case 'selection':
        return payload.selection === state.pending?.selection_id ? state.pending : null;
      case 'bind':
        if (payload.selection !== state.pending?.selection_id) return null;
        state.pending = null;
        state.credential = payload;
        state.connection = { id: connection, status: 'connecting', display_name: 'Test Page' };
        return state.connection;
      case 'activate':
        assert.equal(payload.authorization_id, state.credential.authorization_id);
        state.connection.status = 'connected';
        return state.connection;
      case 'active':
        return state.credential ? [connection] : [];
      case 'reauthorize':
      case 'disconnect':
        state.pending = null;
        state.credential = null;
        state.connection.status = action === 'disconnect' ? 'disconnected' : 'reauthorize';
        return true;
      case 'inbound':
        return { imported: payload.events.length };
      case 'prepare_send': {
        if (sent.has(payload.request_id)) return { created: false, message: sent.get(payload.request_id) };
        if (!state.credential || payload.thread !== thread) throw new BadRequestException();
        const message = { id: randomUUID(), body: payload.body, delivery_status: 'sending' };
        sent.set(payload.request_id, message);
        return { created: true, message, connection_id: connection, page_id: pageId,
          recipient, authorization_id: state.credential.authorization_id };
      }
      case 'credential':
        return state.credential;
      case 'sent': {
        const message = [...sent.values()].find(row => row.id === payload.message);
        message.delivery_status = payload.status;
        return message;
      }
      default: throw new Error('Unexpected Messenger RPC ' + action);
    }
  };
  provider.exchange = t.mock.fn(async () => ({
    token: userToken, user_id: providerUser, expires_at: null,
    pages: [{ id: pageId, name: 'Test Page', access_token: pageToken }],
  }));
  provider.selectPage = t.mock.fn(async () => ({ id: pageId, name: 'Test Page', token: pageToken, expires_at: null }));
  provider.subscribe = t.mock.fn(async () => {});
  provider.send = t.mock.fn(async () => 'mid.out');
  class TestModule {}
  Module({
    controllers: [FacebookController, FacebookWebhookController],
    providers: [
      { provide: Database, useValue: db },
      { provide: FacebookStore, useValue: store },
      { provide: FacebookProvider, useValue: provider },
    ],
  })(TestModule);
  const app = await NestFactory.create(TestModule, { rawBody: true, logger: false, abortOnError: false });
  t.after(() => app.close());
  await app.listen(0, '127.0.0.1');
  const origin = await app.getUrl();
  state.request = (path, { method = 'GET', role = 'owner', data, headers = {} } = {}) => fetch(origin + path, {
    method, headers: { 'Content-Type': 'application/json', ...(role && { Authorization: 'Bearer ' + role }), ...headers },
    body: typeof data === 'string' ? data : JSON.stringify(data),
  });
  state.post = (path, data = {}, role) => state.request(path, { method: 'POST', role, data });
  state.choose = async () => {
    const signup = await (await state.post(base + '/signup')).json();
    const result = await state.post(base + '/connect', { state: signup.state, code: 'one-time-code' });
    assert.equal(result.status, 201);
    const { selectionId } = await result.json();
    return { selectionId, pageId };
  };
  return state;
}

test('Messenger contact sync accepts only local thread IDs and returns only a persisted count', async t => {
  const f = await fixture(t);
  const path = base + '/contact-names';
  const calls = [];
  const claim = { thread, connection, page_id: pageId, participant: recipient, message_id: 'm_inbound' };
  f.store.contactNames = async (action, payload) => {
    calls.push({action, payload});
    if (action === 'claim') return [{ ...claim, authorization_id: f.credential.authorization_id,
      encrypted_token: f.credential.encrypted_token }];
    return { updated: 1, private: 'never returned' };
  };
  for (const [role, status] of [[null, 401], ['viewer', 403], ['outsider', 404]]) {
    assert.equal((await f.post(path, { threads: [thread] }, role)).status, status);
  }
  for (const threads of [undefined, null, [], thread, [recipient], [null], Array(26).fill(thread)]) {
    assert.equal((await f.post(path, { threads })).status, 400);
  }
  assert.equal(calls.length, 0);
  assert.equal((await f.post(base + '/select', await f.choose())).status, 201);
  f.provider.senderName = t.mock.fn(async () => 'Jamie Kim');
  const result = await f.post(path, { threads: [thread.toUpperCase(), thread], name: 'spoofed',
    participant: providerUser, page_id: providerUser, message_id: 'm_other', user: randomUUID() });
  assert.equal(result.status, 200);
  assert.match(result.headers.get('cache-control'), /no-store/);
  assert.deepEqual(await result.json(), {updated: 1});
  assert.deepEqual(calls, [
    {action: 'claim', payload: {workspace, user: f.owner, threads: [thread]}},
    {action: 'apply', payload: {workspace, user: f.owner, profiles: [
      {...claim, authorization_id: f.credential.authorization_id, name: 'Jamie Kim'},
    ]}},
  ]);
  assert.deepEqual(f.provider.senderName.mock.calls[0].arguments.slice(0, 4), [pageToken, pageId, recipient, 'm_inbound']);
});

test('Messenger can populate one name even when another sender or grant is unavailable', async t => {
  const f = await fixture(t);
  assert.equal((await f.post(base + '/select', await f.choose())).status, 201);
  const path = base + '/contact-names';
  const threads = Array.from({length: 5}, () => randomUUID());
  const claimed = [...threads, randomUUID()].map((id, i) => ({
    thread: id, connection, page_id: i === 1 ? providerUser : pageId, message_id: 'm_' + i,
    participant: recipient, authorization_id: f.credential.authorization_id,
    encrypted_token: f.credential.encrypted_token,
  }));
  let saved;
  f.store.contactNames = async (action, data) => {
    if (action === 'claim') return claimed;
    saved = data.profiles;
    return {updated: saved.length};
  };
  f.provider.senderName = t.mock.fn(async (_token, _pageId, _sender, mid) => {
    if (mid === 'm_2') throw new FacebookFailure(190);
    return mid === 'm_0' || mid === 'm_3' ? null : 'Sam';
  });
  assert.deepEqual(await (await f.post(path, {threads}, 'member')).json(), {updated: 1});
  assert.equal(saved[0].thread, threads[4]);
  assert.equal(saved[0].name, 'Sam');
  assert.equal(f.provider.senderName.mock.callCount(), 4);
  assert.equal(f.connection.status, 'connected');
  assert.ok(!f.actions.some(row => row.action === 'reauthorize'));
  assert.equal(f.provider.send.mock.callCount(), 0);
  claimed.length = 0;
  assert.deepEqual(await (await f.post(path, {threads})).json(), {updated: 0});
  assert.equal(f.provider.senderName.mock.callCount(), 4);
});

test('Messenger HTTP restricts Page access, consumes OAuth state once and never returns either credential', async t => {
  const f = await fixture(t);
  const remove = base + '/connections/' + connection;
  for (const [role, status] of [[null, 401], ['outsider', 404], ['member', 403], ['viewer', 403]]) {
    for (const action of ['/signup', '/connect', '/select']) {
      assert.equal((await f.post(base + action, {}, role)).status, status);
    }
    assert.equal((await f.request(remove, { method: 'DELETE', role })).status, status);
  }
  assert.equal(f.actions.length, 0);
  const response = await f.post(base + '/signup');
  assert.match(response.headers.get('cache-control'), /no-store/);
  const signup = await response.json();
  assert.match(signup.state, /^[a-f0-9]{64}$/);
  assert.equal(new URL(signup.url).searchParams.get('state'), signup.state);
  assert.deepEqual(f.attempt, { workspace, user: f.owner, state_hash: stateHash(signup.state) });
  const input = { state: signup.state, code: 'one-time-code' };
  assert.equal((await f.post(base + '/connect', { ...input, code: 'bad code' })).status, 400);
  assert.equal((await f.post(base + '/connect', { ...input, state: 'a'.repeat(64) })).status, 400);
  const result = await f.post(base + '/connect', input);
  assert.equal(result.status, 201);
  const choice = await result.json();
  assert.deepEqual(choice.pages, [{ id: pageId, name: 'Test Page' }]);
  assert.ok(choice.expiresIn > 0 && choice.expiresIn <= 120);
  assert.ok(!JSON.stringify(choice).includes(userToken));
  assert.ok(!JSON.stringify(f.pending).includes('private-'));
  assert.equal(openFacebookPendingToken(f.pending.encrypted_token, f.store.key(), workspace, choice.selectionId), userToken);
  assert.equal((await f.post(base + '/connect', input)).status, 400);
  assert.equal(f.provider.exchange.mock.callCount(), 1);
  const selected = { selectionId: choice.selectionId, pageId };
  assert.equal((await f.post(base + '/select', { ...selected, pageId: '999999' })).status, 400);
  assert.equal(f.provider.selectPage.mock.callCount(), 0);
  assert.deepEqual(await (await f.post(base + '/select', selected)).json(), { id: connection });
  assert.deepEqual(f.provider.selectPage.mock.calls[0].arguments, [userToken, pageId, providerUser]);
  assert.deepEqual(f.provider.subscribe.mock.calls[0].arguments, [pageToken, pageId]);
  assert.equal(openFacebookToken(f.credential.encrypted_token, f.store.key(), workspace, pageId), pageToken);
  assert.equal((await f.post(base + '/select', selected)).status, 400);
  assert.equal(f.provider.subscribe.mock.callCount(), 1);
  const config = await (await f.request(base + '/configuration', { role: 'viewer' })).json();
  assert.deepEqual(config, { enabled: true, schemaReady: true, role: 'viewer', connections: [f.connection] });
  assert.equal(config.connections[0].status, 'connected');
  delete process.env.FACEBOOK_TOKEN_ENCRYPTION_KEY;
  const disabled = await (await f.request(base + '/configuration', { role: 'viewer' })).json();
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.schemaReady, true);
  assert.equal((await f.post(base + '/signup')).status, 503);
  await f.request(remove, { method: 'DELETE' });
  assert.equal(f.credential, null);
  assert.equal(f.connection.status, 'disconnected');
});

test('Page reads never imply publishing or public replies and losing content access leaves Messenger connected', async t => {
  const f = await fixture(t);
  const old = process.env.META_FACEBOOK_CONTENT_CONFIG_ID;
  process.env.META_FACEBOOK_CONTENT_CONFIG_ID = '987654321000001';
  t.after(() => {
    if (old === undefined) delete process.env.META_FACEBOOK_CONTENT_CONFIG_ID;
    else process.env.META_FACEBOOK_CONTENT_CONFIG_ID = old;
  });
  assert.equal((await f.post(base + '/select', await f.choose())).status, 201);
  const config = async role => (await f.request(base + '/configuration', { role })).json();
  f.store.content = async action => {
    assert.equal(action, 'active');
    return [connection];
  };
  for (const role of ['owner', 'member', 'viewer']) {
    const result = await config(role);
    assert.equal(result.contentEnabled, true);
    assert.deepEqual(result.connections, [
      { ...f.connection, status: 'connected', contentConnected: true, canPublishPosts: false, canReplyToComments: false },
    ]);
  }
  f.store.content = async () => [];
  assert.deepEqual((await config('owner')).connections, [
    { ...f.connection, status: 'connected', contentConnected: false, canPublishPosts: false, canReplyToComments: false },
  ]);
  f.store.content = async () => { throw new ServiceUnavailableException(); };
  assert.deepEqual(await config('owner'), { enabled: true, schemaReady: true, role: 'owner', connections: [f.connection] });
});

test('Messenger HTTP cleans up a failed subscription and stops a selection invalidated while Meta verifies access', async t => {
  const f = await fixture(t);
  f.provider.subscribe.mock.mockImplementationOnce(async () => { throw new FacebookFailure(190); });
  assert.equal((await f.post(base + '/select', await f.choose())).status, 502);
  assert.equal(f.connection.status, 'reauthorize');
  const previous = f.actions.find(row => row.action === 'bind').payload;
  assert.deepEqual(f.actions.at(-1), { action: 'reauthorize', payload: {
    workspace, connection, authorization_id: previous.authorization_id,
  } });
  const selection = await f.choose();
  f.provider.selectPage.mock.mockImplementationOnce(async () => {
    f.pending = null;
    return { token: pageToken, expires_at: null };
  });
  assert.equal((await f.post(base + '/select', selection)).status, 400);
  assert.equal(f.provider.subscribe.mock.callCount(), 1);
  assert.equal(f.actions.some(row => row.action === 'activate'), false);
});

test('Messenger HTTP signs exact webhook bytes, ignores dashboard samples and propagates persistence failures', async t => {
  const f = await fixture(t);
  const verify = token => f.request(webhook + '?hub.mode=subscribe&hub.verify_token=' + token + '&hub.challenge=002345');
  assert.equal(await (await verify('verify-fixture')).text(), '002345');
  assert.equal((await verify('wrong')).status, 403);
  const envelope = { object: 'page', entry: [{ id: pageId, messaging: [{
    sender: { id: recipient }, recipient: { id: pageId }, timestamp: Date.now() - 1000,
    message: { mid: 'mid.in', text: 'Hello' },
  }] }] };
  const raw = JSON.stringify(envelope, null, 2);
  const deliver = (data, signed = data) => f.request(webhook, {
    method: 'POST', role: null, data,
    headers: { 'x-hub-signature-256': 'sha256=' + createHmac('sha256', process.env.META_APP_SECRET).update(signed).digest('hex') },
  });
  assert.equal((await f.post(webhook, envelope, null)).status, 401);
  assert.equal((await deliver(raw, JSON.stringify(envelope))).status, 401);
  assert.equal((await deliver(raw.replace(pageId, '0'))).status, 200);
  assert.equal((await deliver(raw.replace(pageId, '999999'))).status, 400);
  assert.equal(f.actions.length, 0);
  assert.equal((await deliver(raw)).status, 200);
  assert.deepEqual(f.actions, [{ action: 'inbound', payload: { events: [{
    page_id: pageId, from: recipient, id: 'mid.in', body: 'Hello', kind: 'text', event: 'message',
    timestamp: new Date(envelope.entry[0].messaging[0].timestamp).toISOString(),
  }] } }]);
  f.failOperation = 'inbound';
  assert.equal((await deliver(raw)).status, 503);
});

test('Messenger HTTP keeps one send per request across replays, unknown outcomes and failed receipt persistence', async t => {
  const f = await fixture(t);
  assert.equal((await f.post(base + '/select', await f.choose())).status, 201);
  const request = { requestId: randomUUID(), body: '  Reply  ' };
  const send = data => f.post(messages, data, 'member');
  assert.equal((await f.post(messages, request, 'viewer')).status, 403);
  assert.equal((await send({ ...request, body: 'x'.repeat(2001) })).status, 400);
  assert.equal(f.provider.send.mock.callCount(), 0);
  const accepted = await (await send(request)).json();
  assert.equal(accepted.delivery_status, 'accepted');
  assert.deepEqual(f.provider.send.mock.calls[0].arguments, [pageToken, pageId, recipient, 'Reply']);
  assert.deepEqual(await (await send(request)).json(), accepted);
  assert.equal(f.provider.send.mock.callCount(), 1);
  f.provider.send.mock.mockImplementationOnce(async () => { throw new FacebookFailure(0, true); });
  const timeout = { ...request, requestId: randomUUID() };
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal((await (await send(timeout)).json()).delivery_status, 'unknown');
  }
  assert.equal(f.provider.send.mock.callCount(), 2);
  const unavailable = { ...request, requestId: randomUUID() };
  f.failOperation = 'sent';
  assert.equal((await send(unavailable)).status, 503);
  f.failOperation = null;
  assert.equal((await (await send(unavailable)).json()).delivery_status, 'sending');
  assert.equal(f.provider.send.mock.callCount(), 3);
  f.provider.send.mock.mockImplementationOnce(async () => { throw new FacebookFailure(190); });
  const expired = await send({ ...request, requestId: randomUUID() });
  assert.equal((await expired.json()).delivery_status, 'failed');
  assert.equal(f.connection.status, 'reauthorize');
  assert.equal(f.credential, null);
});
