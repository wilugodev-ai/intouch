import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(new URL('../apps/api/package.json', import.meta.url));
require('reflect-metadata');
const {
  Module, BadRequestException, ConflictException, ForbiddenException, UnauthorizedException, ServiceUnavailableException,
} = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { Database } = require('./dist/database');
const { FacebookContentController } = require('./dist/facebook-content');
const { FacebookProvider } = require('./dist/facebook-provider');
const { FacebookStore } = require('./dist/facebook-store');
const { openFacebookContent, sealFacebookContent, stateHash } = require('./dist/facebook-rules');

const workspace = randomUUID();
const connection = randomUUID();
const page = '12345678901234567';
const other = '22345678901234567';
const post = page + '_10234567890123456';
const comment = '30001234567890123';
const appId = '123450987654321';
const userToken = 'content-http-user-token-fixture';
const pageToken = 'content-http-page-token-fixture';
const created_time = '2026-04-01T00:00:00+0000';
const comments = '/posts/' + post + '/comments';
const replies = comments + '/' + comment + '/replies';
const photo = () => ({ requestId: randomUUID(), confirm: true, photoUrl: 'https://images.example.com/one.jpg', caption: '  New post  ' });

// Exercise actual Nest routing, workspace authorization, encrypted credentials, signed
// references and Graph serialization. Only database and Meta transport use fixtures.
async function fixture(t, { simulateWriteApproval = false } = {}) {
  const env = {
    META_APP_ID: appId, META_APP_SECRET: 'content-http-fixture-secret', META_GRAPH_API_VERSION: 'v27.0',
    META_FACEBOOK_CONFIG_ID: '109876543210987', META_FACEBOOK_CONTENT_CONFIG_ID: '209876543210987',
    WEB_ORIGIN: 'https://touchlumo.com', FACEBOOK_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  };
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
  }
  const users = { owner: randomUUID(), member: randomUUID(), viewer: randomUUID(), outsider: randomUUID() };
  const db = new Database();
  const store = new FacebookStore(db);
  const provider = new FacebookProvider();
  if (simulateWriteApproval) {
    t.mock.method(provider, 'contentCapabilities', () => ({ canPublishPosts: true, canReplyToComments: true }));
  }
  const f = {
    users, store, calls: [], actions: [], responses: [], operations: new Map(),
    grant: { page_id: page, authorization_id: randomUUID(), encrypted_token: sealFacebookContent(pageToken, store.key(), workspace, page) },
  };
  db.authenticated = async auth => {
    const role = auth?.slice('Bearer '.length);
    if (!Object.hasOwn(users, role)) throw new UnauthorizedException();
    const user = { id: users[role] };
    const client = {
      from(table) {
        assert.equal(table, 'workspace_members');
        const filters = {};
        return {
          select() { return this; },
          eq(key, value) { filters[key] = value; return this; },
          maybeSingle() {
            const allowed = filters.user_id === user.id && filters.workspace_id === workspace && role !== 'outsider';
            return { data: allowed ? { role } : null, error: null };
          },
        };
      },
    };
    return { user, client };
  };
  store.content = async (action, payload) => {
    f.actions.push({ action, payload });
    if (payload.workspace !== workspace || payload.connection !== connection) throw new ForbiddenException();
    if (f.unavailable === action) throw new ServiceUnavailableException();
    switch (action) {
      case 'begin':
        f.attempt = payload;
        return true;
      case 'consume':
        if (!f.attempt || f.attempt.state_hash !== payload.state_hash || f.attempt.user !== payload.user) throw new BadRequestException();
        f.attempt = null;
        return { page_id: page, authorization_id: randomUUID() };
      case 'bind':
        f.grant = payload;
        return { authorization_id: payload.authorization_id };
      case 'context':
        if (!f.grant || (payload.authorization_id && payload.authorization_id !== f.grant.authorization_id)) throw new ForbiddenException();
        return f.grant;
      case 'reauthorize':
      case 'disconnect':
        f.grant = null;
        return true;
      case 'claim': {
        const previous = f.operations.get(payload.request);
        if (previous) {
          if (previous.fingerprint !== payload.fingerprint) throw new ConflictException();
          return { claimed: false, operation: previous };
        }
        const op = {
          id: payload.request, kind: payload.kind, status: 'sending', updated_at: new Date().toISOString(),
          fingerprint: payload.fingerprint, actor: payload.user,
        };
        f.operations.set(op.id, op);
        return { claimed: true, operation: op };
      }
      case 'finish': {
        const op = f.operations.get(payload.request);
        assert.equal(payload.user, op.actor);
        return Object.assign(op, { status: payload.status, provider_id: payload.provider_id });
      }
      case 'operations': return [...f.operations.values()];
      default: throw new Error('Unexpected RPC action ' + action);
    }
  };

  class TestModule {}
  Module({
    controllers: [FacebookContentController],
    providers: [
      { provide: FacebookStore, useValue: store },
      { provide: FacebookProvider, useValue: provider },
    ],
  })(TestModule);
  const app = await NestFactory.create(TestModule, { logger: false, abortOnError: false });
  t.after(() => app.close());
  await app.listen(0, '127.0.0.1');
  const base = await app.getUrl() + '/v1/facebook/' + workspace + '/connections/' + connection;
  const local = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    f.calls.push({ url: new URL(input), ...init });
    const reply = f.responses.shift();
    if (reply instanceof Error) throw reply;
    if (typeof reply === 'function') return reply();
    return reply instanceof Response ? reply : Response.json(reply);
  });
  f.request = async (path, role = 'owner', data, method = data ? 'POST' : 'GET') => {
    const response = await local(base + path, {
      method, headers: { 'Content-Type': 'application/json', ...(role && { Authorization: 'Bearer ' + role }) },
      body: JSON.stringify(data), redirect: 'error',
    });
    const raw = await response.text();
    assert.ok(!raw.includes(pageToken) && !raw.includes(userToken));
    return { status: response.status, headers: response.headers, body: JSON.parse(raw) };
  };
  f.read = async (role = 'member') => {
    f.responses.push({ data: [{ id: post, created_time }] }, { data: [{ id: comment, created_time }] });
    const list = await f.request('/posts', role);
    assert.equal(list.status, 200);
    assert.match(list.headers.get('cache-control'), /no-store/);
    const postRef = list.body.rows[0].reference;
    const discussion = await f.request(comments + '?reference=' + postRef, role);
    assert.equal(discussion.status, 200);
    return { postRef, commentRef: discussion.body.rows[0].reference };
  };
  return f;
}

test('Page content signup is owner-only, consumes state once and binds only the connected Page', async t => {
  const f = await fixture(t);
  f.grant = null;
  for (const [role, status] of [[null, 401], ['outsider', 404], ['viewer', 403], ['member', 403]]) {
    assert.equal((await f.request('/content/signup', role, {})).status, status);
    assert.equal((await f.request('/content/connect', role, {})).status, status);
    assert.equal((await f.request('/content', role, undefined, 'DELETE')).status, status);
    assert.equal((await f.request('/photos', role, photo())).status, status);
  }
  assert.equal(f.actions.length, 0);
  const start = async () => {
    const signup = await f.request('/content/signup', 'owner', {});
    assert.equal(signup.status, 201);
    assert.match(signup.headers.get('cache-control'), /no-store/);
    const { state, url } = signup.body;
    assert.equal(new URL(url).searchParams.get('config_id'), process.env.META_FACEBOOK_CONTENT_CONFIG_ID);
    assert.deepEqual(f.attempt, { workspace, connection, user: f.users.owner, state_hash: stateHash(state) });
    return { state, code: 'one-time-code' };
  };
  const scopes = ['pages_show_list', 'pages_read_engagement', 'pages_read_user_content'];
  const user = { app_id: appId, user_id: '10000000777777', type: 'USER', is_valid: true, expires_at: 0, scopes };
  const selected = { id: page, name: 'Connected Page', tasks: ['MODERATE'] };
  const token = { access_token: userToken, expires_in: 86400 * 60 };
  const first = await start();
  const connect = data => f.request('/content/connect', 'owner', data);
  assert.equal((await connect({ ...first, state: '0'.repeat(64) })).status, 400);
  assert.equal(f.calls.length, 0);
  f.responses.push(token, { data: user }, { data: [{ ...selected, id: other }] });
  assert.equal((await connect(first)).status, 400);
  assert.equal((await connect(first)).status, 400);
  assert.equal(f.grant, null);
  assert.equal(f.calls.length, 3);
  const second = await start();
  f.responses.push(token, { data: user }, { data: [selected] }, { data: user },
    { data: [{ ...selected, access_token: pageToken }] }, { data: { ...user, type: 'PAGE', profile_id: page } });
  assert.deepEqual((await connect(second)).body, { contentConnected: true });
  assert.equal(openFacebookContent(f.grant.encrypted_token, f.store.key(), workspace, page), pageToken);
  assert.equal(f.grant.provider_user_id, user.user_id);
  assert.equal(f.grant.page_id, page);
  assert.equal((await connect(second)).status, 400);
  assert.equal(f.calls.length, 9);
  assert.ok(f.calls.every(call => call.method === 'GET'));
  await f.read('owner');
  assert.deepEqual((await f.request('/content', 'owner', undefined, 'DELETE')).body, { contentConnected: false });
  assert.equal((await f.request('/posts')).status, 403);
});

test('A content grant permits reads for the whole team and blocks public writes before any operation or Graph request', async t => {
  const f = await fixture(t);
  for (const role of ['owner', 'member', 'viewer']) {
    const { commentRef } = await f.read(role);
    const count = f.actions.length;
    const reply = await f.request(replies, role, {
      requestId: randomUUID(), reference: commentRef, message: 'Thank you', confirm: true, canReplyToComments: true,
    });
    const publish = await f.request('/photos', role, { ...photo(), canPublishPosts: true });
    assert.equal(reply.status, 403);
    assert.equal(publish.status, 403);
    if (role === 'owner') {
      assert.match(reply.body.message, /Reply directly on Facebook/);
      assert.match(publish.body.message, /Publish directly on Facebook/);
    }
    assert.equal(f.actions.length, count);
  }
  assert.equal(f.calls.length, 6);
  assert.ok(f.calls.every(call => call.method === 'GET'));
  assert.equal(f.operations.size, 0);
  assert.deepEqual((await f.request('/operations')).body, { rows: [] });
});

test('Only current actor, grant, post and comment references can authorize a public reply', async t => {
  const f = await fixture(t, { simulateWriteApproval: true });
  assert.equal((await f.request('/posts', 'outsider')).status, 404);
  assert.equal((await f.request('/posts?after=https%3A%2F%2Fexample.com', 'member')).status, 400);
  const { postRef, commentRef } = await f.read();
  const data = { requestId: randomUUID(), confirm: true, message: '  Thank you  ', reference: commentRef };
  assert.equal((await f.request(comments, 'member')).status, 400);
  assert.equal((await f.request(comments + '?reference=' + postRef, 'owner')).status, 400);
  assert.equal((await f.request(replies, 'viewer', data)).status, 403);
  assert.equal((await f.request(replies, 'owner', data)).status, 400);
  const forged = commentRef.slice(0, -1) + (commentRef.endsWith('a') ? 'b' : 'a');
  for (const changes of [
    { reference: forged }, { reference: postRef }, { confirm: false }, { requestId: 'invalid' }, { message: ' ' },
  ]) assert.equal((await f.request(replies, 'member', { ...data, ...changes })).status, 400);
  assert.equal((await f.request(replies.replace(comment, other), 'member', data)).status, 400);
  assert.equal((await f.request(replies.replace(post, page + '_' + other), 'member', data)).status, 400);
  assert.equal(f.operations.size, 0);
  assert.equal(f.calls.length, 2);
  f.responses.push({ id: other });
  const accepted = await f.request(replies, 'member', data);
  assert.equal(accepted.status, 201);
  assert.equal(accepted.body.status, 'completed');
  assert.equal(accepted.body.provider_id, other);
  assert.equal(f.calls[2].url.pathname, '/v27.0/' + comment + '/comments');
  assert.deepEqual(JSON.parse(f.calls[2].body), { message: 'Thank you' });
  assert.deepEqual((await f.request(replies, 'member', data)).body, accepted.body);
  assert.equal((await f.request(replies, 'member', { ...data, message: 'Changed' })).status, 409);
  f.grant.authorization_id = randomUUID();
  assert.equal((await f.request(replies, 'member', { ...data, requestId: randomUUID() })).status, 400);
  assert.equal(f.calls.length, 3);
  const viewer = await f.read('viewer');
  assert.equal((await f.request(replies, 'viewer', { ...data, reference: viewer.commentRef })).status, 403);
});

test('Photos require owner confirmation, target the authorized Page and keep a single public write during replays', async t => {
  const f = await fixture(t, { simulateWriteApproval: true });
  const item = { ...photo(), pageId: other };
  for (const changes of [
    { confirm: false }, { photoUrl: 'http://localhost/x.jpg' }, { photoUrl: 'https://127.0.0.1/x.jpg' },
    { caption: 'x'.repeat(2201) }, { requestId: 'invalid' },
  ]) assert.equal((await f.request('/photos', 'owner', { ...item, ...changes })).status, 400);
  assert.equal(f.operations.size, 0);
  assert.equal(f.calls.length, 0);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.responses.push(() => { started.resolve(); return release.promise; });
  const publish = () => f.request('/photos', 'owner', item);
  const pending = publish();
  try {
    const requested = await Promise.race([started.promise.then(() => true), pending.then(() => false)]);
    assert.equal(requested, true);
    assert.equal((await publish()).body.status, 'sending');
  } finally {
    release.resolve(Response.json({ id: other, post_id: post }));
  }
  const result = await pending;
  assert.equal(result.status, 201);
  assert.deepEqual(result.body, { id: item.requestId, kind: 'photo', status: 'completed', updated_at: result.body.updated_at, provider_id: post });
  assert.deepEqual((await publish()).body, result.body);
  assert.equal(f.calls.length, 1);
  const [call] = f.calls;
  assert.equal(call.url.href.split('?')[0], 'https://graph.facebook.com/v27.0/' + page + '/photos');
  assert.equal(call.headers.Authorization, 'Bearer ' + pageToken);
  assert.deepEqual(JSON.parse(call.body), { published: true, url: item.photoUrl, caption: 'New post' });
  const history = await f.request('/operations', 'viewer');
  assert.deepEqual(history.body.rows, [result.body]);
  assert.equal(JSON.stringify(f.actions).includes(item.photoUrl), false);
});

test('Failed, uncertain and unsaved public writes cannot be repeated, including after a stale claim', async t => {
  const f = await fixture(t, { simulateWriteApproval: true });
  f.responses.push(
    Response.json({ error: { code: 10, message: pageToken } }, { status: 403 }),
    new Error(pageToken), {}, { id: other, post_id: post },
  );
  for (const status of ['failed', 'unknown', 'unknown']) {
    const item = photo();
    for (let i = 0; i < 2; i++) assert.equal((await f.request('/photos', 'owner', item)).body.status, status);
  }
  const item = photo();
  f.unavailable = 'finish';
  assert.equal((await f.request('/photos', 'owner', item)).status, 503);
  f.unavailable = null;
  assert.equal((await f.request('/photos', 'owner', item)).body.status, 'sending');
  f.operations.get(item.requestId).updated_at = new Date(Date.now() - 130_000).toISOString();
  assert.equal((await f.request('/photos', 'owner', item)).body.status, 'unknown');
  assert.equal(f.calls.length, 4);
  f.responses.push(Response.json({ error: { code: 190, message: pageToken } }, { status: 400 }));
  assert.equal((await f.request('/photos', 'owner', photo())).body.status, 'failed');
  assert.equal(f.actions.at(-1).action, 'reauthorize');
  assert.equal((await f.request('/posts')).status, 403);
  assert.equal(f.calls.length, 5);
});
