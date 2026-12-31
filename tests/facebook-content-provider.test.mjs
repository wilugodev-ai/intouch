import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(new URL('../apps/api/package.json', import.meta.url));
require('reflect-metadata');
const { FacebookProvider, FacebookFailure } = require('./dist/facebook-provider');

const appId = '123456789012345';
const userId = '12345678901234567';
const pageId = '12345678901234578';
const other = '21234567890123456';
const story = '88765432198765432';
const post = pageId + '_' + story;
const comment = '99987654321987654';
const userToken = 'facebook-content-user-token-fixture';
const pageToken = 'facebook-content-page-token-fixture';
const scopes = ['pages_show_list', 'pages_read_engagement', 'pages_read_user_content'];
const user = {
  app_id: appId, user_id: userId, type: 'USER', is_valid: true, scopes,
  expires_at: Math.floor(Date.now() / 1000) + 86400 * 60,
};
const tasks = ['MODERATE'];
const selected = { id: pageId, name: 'Page', tasks, access_token: pageToken };
const page = { ...user, type: 'PAGE', profile_id: pageId, scopes: scopes.slice(1), expires_at: 0 };
const created_time = '2026-11-30T12:00:00+0000';
const createdTime = '2026-11-30T12:00:00.000Z';

function setup(t, responses = []) {
  const settings = {
    WEB_ORIGIN: 'https://touchlumo.com', META_GRAPH_API_VERSION: 'v27.0',
    META_APP_ID: appId, META_APP_SECRET: 'facebook-content-fixture-secret',
    META_FACEBOOK_CONFIG_ID: '123456789098765', META_FACEBOOK_CONTENT_CONFIG_ID: '234567890987654',
  };
  for (const [key, value] of Object.entries(settings)) {
    const original = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
  }
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    calls.push({ url: new URL(input), ...init });
    const value = responses.shift();
    if (value instanceof Error) throw value;
    return value instanceof Response ? value : Response.json(value);
  });
  return { provider: new FacebookProvider(), calls };
}

test('Page content requires a separate login configuration and retains the existing Messenger callback', async t => {
  const { provider, calls } = setup(t);
  const login = new URL(provider.authorizationUrl('state', true));
  assert.equal(login.searchParams.get('config_id'), process.env.META_FACEBOOK_CONTENT_CONFIG_ID);
  assert.equal(login.searchParams.has('scope'), false);
  assert.equal(login.searchParams.get('redirect_uri'), 'https://touchlumo.com/facebook/callback');
  assert.equal(new URL(provider.authorizationUrl('messenger')).searchParams.get('config_id'), process.env.META_FACEBOOK_CONFIG_ID);
  process.env.META_FACEBOOK_CONTENT_CONFIG_ID = process.env.META_FACEBOOK_CONFIG_ID;
  assert.equal(provider.configured(true), false);
  delete process.env.META_FACEBOOK_CONTENT_CONFIG_ID;
  assert.equal(provider.configured(), true);
  await assert.rejects(provider.posts(pageToken, pageId), error => error.getStatus() === 503);
  assert.equal(calls.length, 0);
});

test('OAuth accepts a moderator with just the two Page reads and only lists Pages covered by those reads', async t => {
  const granted = { ...user, granular_scopes: [
    { scope: 'pages_read_user_content', target_ids: [pageId, '222222'] },
    { scope: 'pages_read_engagement', target_ids: [pageId, '111111', '222222'] },
    { scope: 'pages_manage_posts', target_ids: [other] },
    { scope: 'pages_manage_engagement', target_ids: [other] },
    { scope: 'pages_messaging', target_ids: [other] },
  ] };
  const { provider, calls } = setup(t, [
    { access_token: 'content-short-token-fixture', expires_in: 3600 },
    { access_token: userToken }, { data: granted },
    { data: [
      { ...selected, id: '111111', tasks: ['MODERATE', 'MESSAGING'] },
      { ...selected, id: '222222', tasks: ['CREATE_CONTENT'] },
      { ...selected, id: other, tasks: ['PROFILE_PLUS_FULL_CONTROL'] },
      { ...selected, tasks: ['PROFILE_PLUS_MODERATE'] },
    ] },
    { data: granted }, { data: [selected] }, { data: page },
  ]);
  delete process.env.META_FACEBOOK_CONFIG_ID;
  assert.equal(provider.configured(), false);
  assert.equal(provider.configured(true), true);
  const grant = await provider.exchange('fixture-code', true);
  assert.deepEqual(grant.pages, [{ id: pageId, name: 'Page' }]);
  assert.deepEqual(await provider.selectPage(grant.token, pageId, grant.user_id, true), {
    id: pageId, name: 'Page', token: pageToken, expires_at: null,
  });
  assert.equal(calls[0].url.searchParams.get('redirect_uri'), 'https://touchlumo.com/facebook/callback');
  assert.equal(calls[1].url.searchParams.get('grant_type'), 'fb_exchange_token');
  assert.equal(calls[3].url.searchParams.get('fields'), 'id,name,tasks');
  assert.equal(calls[5].url.searchParams.get('fields'), 'id,name,tasks,access_token');
  assert.equal(calls[6].url.searchParams.get('input_token'), pageToken);
  assert.equal(calls.length, 7);
  assert.ok(calls.every(call => call.method === 'GET'));
});

test('Content denies incomplete grants or changed Page access and cannot authorize Messenger', async t => {
  const invalidUsers = scopes.map(missing => ({ ...user, scopes: scopes.filter(s => s !== missing) }));
  const invalidPages = [
    ...page.scopes.map(missing => ({ ...page, scopes: page.scopes.filter(s => s !== missing) })),
    { ...page, granular_scopes: [{ scope: 'pages_read_user_content', target_ids: [other] }] },
    { ...page, profile_id: other },
  ];
  const { provider, calls } = setup(t, [
    ...invalidUsers.map(data => ({ data })),
    ...invalidPages.flatMap(data => [{ data: user }, { data: [selected] }, { data }]),
    { data: user }, { data: [{ ...selected, tasks: ['CREATE_CONTENT'] }] },
    { data: user },
  ]);
  for (let i = 0; i < invalidUsers.length + invalidPages.length + 1; i++) {
    await assert.rejects(provider.selectPage(userToken, pageId, userId, true), error => error.getStatus() === 400);
  }
  await assert.rejects(provider.selectPage(userToken, pageId, userId), error => error.getStatus() === 400);
  assert.equal(calls.length, invalidUsers.length + invalidPages.length * 3 + 3);
});

test('Published posts and top-level comments expose only display fields and bounded cursors', async t => {
  const link = 'https://www.facebook.com/' + pageId + '/posts/' + story;
  const after = 'cursor+/=';
  const { provider, calls } = setup(t, [
    { data: [
      { id: post, message: 'Launch', created_time, permalink_url: link + '?access_token=' + pageToken, access_token: pageToken },
      { id: pageId + '_' + other, created_time, permalink_url: 'https://www.facebook.com.evil.invalid/' },
    ], paging: { next: 'https://untrusted.invalid/?access_token=' + pageToken, cursors: { after } } },
    { data: [], paging: { cursors: { after: 'unused' } } },
    new Response(JSON.stringify({ data: [
      { id: story + '_' + comment, message: 'Question', created_time, from: { name: 'Visitor', id: userId } },
      { id: post + '_' + other, created_time },
      { id: comment, created_time },
    ], paging: { next: 'https://graph.facebook.com', cursors: { after: pageToken } } }).replace('"' + comment + '"', comment)),
  ]);
  assert.deepEqual(await provider.posts(pageToken, pageId), {
    rows: [
      { id: post, message: 'Launch', createdTime, permalink: link },
      { id: pageId + '_' + other, message: '', createdTime, permalink: null },
    ], after,
  });
  assert.deepEqual(await provider.posts(pageToken, pageId, after), { rows: [], after: null });
  assert.deepEqual(await provider.comments(pageToken, pageId, post), {
    rows: [
      { id: story + '_' + comment, message: 'Question', createdTime, author: 'Visitor' },
      { id: post + '_' + other, message: '', createdTime, author: null },
      { id: comment, message: '', createdTime, author: null },
    ], after: null,
  });
  assert.equal(calls[0].url.pathname, '/v27.0/' + pageId + '/published_posts');
  assert.equal(calls[1].url.searchParams.get('after'), after);
  assert.equal(calls[2].url.pathname, '/v27.0/' + post + '/comments');
  assert.equal(calls[2].url.searchParams.get('filter'), 'toplevel');
  for (const call of calls) {
    assert.equal(call.url.origin, 'https://graph.facebook.com');
    assert.equal(call.url.searchParams.get('limit'), '25');
    assert.equal(call.url.href.includes(pageToken), false);
    assert.equal(call.headers.Authorization, 'Bearer ' + pageToken);
    assert.equal(call.url.searchParams.get('appsecret_proof'), createHmac('sha256', process.env.META_APP_SECRET).update(pageToken).digest('hex'));
    assert.equal(call.redirect, 'error');
    assert.equal(call.method, 'GET');
  }
});

test('Even legacy Page credentials cannot send public writes with the current App Review permissions', async t => {
  const { provider, calls } = setup(t);
  const denied = error => error instanceof FacebookFailure && error.code === 10 && !error.uncertain;
  await assert.rejects(provider.replyComment(pageToken, pageId, post, comment, 'Thanks!'), denied);
  await assert.rejects(provider.publishPhoto(pageToken, pageId, 'https://images.example.com/photo.jpg', 'Hello'), denied);
  assert.equal(calls.length, 0);
});

// Retain coverage of the write implementation without enabling it in the application.
function simulateWriteApproval(t, provider) {
  t.mock.method(provider, 'contentCapabilities', () => ({ canPublishPosts: true, canReplyToComments: true }));
}

test('With simulated approval, Page replies and photo publishing use the expected Graph paths and validate receipts', async t => {
  const { provider, calls } = setup(t, [
    { id: story + '_' + other }, { id: other }, { id: other, post_id: post }, { id: other },
  ]);
  const url = 'https://images.example.com/photo.jpg';
  simulateWriteApproval(t, provider);
  const target = story + '_' + comment;
  assert.equal(await provider.replyComment(pageToken, pageId, post, target, 'Thanks!'), story + '_' + other);
  assert.equal(await provider.replyComment(pageToken, pageId, post, comment, 'Thanks!'), other);
  assert.equal(await provider.publishPhoto(pageToken, pageId, url, 'Our news'), post);
  assert.equal(await provider.publishPhoto(pageToken, pageId, url, ''), other);
  assert.equal(calls[0].url.pathname, '/v27.0/' + target + '/comments');
  assert.equal(calls[1].url.pathname, '/v27.0/' + comment + '/comments');
  assert.deepEqual(JSON.parse(calls[0].body), { message: 'Thanks!' });
  assert.equal(calls[2].url.pathname, '/v27.0/' + pageId + '/photos');
  assert.deepEqual(JSON.parse(calls[2].body), { url, caption: 'Our news', published: true });
  assert.ok(calls.every(call => call.method === 'POST' && call.headers.Authorization === 'Bearer ' + pageToken));
});

test('Invalid relationships, cursor injection, unsafe photos and oversized messages cannot trigger Graph writes', async t => {
  const { provider, calls } = setup(t, [
    { data: [{ id: other + '_' + story, created_time }] },
    { data: [{ id: other + '_' + comment, created_time }] },
    { data: [{ id: post, created_time: 'invalid' }] },
  ]);
  simulateWriteApproval(t, provider);
  await assert.rejects(provider.posts(pageToken, pageId, 'https://evil.invalid'), FacebookFailure);
  await assert.rejects(provider.comments(pageToken, pageId, other + '_' + story), FacebookFailure);
  for (const bad of ['../me', post + '/comments', other + '_' + comment, other + '_' + story + '_' + comment]) {
    await assert.rejects(provider.replyComment(pageToken, pageId, post, bad, 'Hello'), FacebookFailure);
  }
  await assert.rejects(provider.replyComment(pageToken, pageId, post, comment, 'x'.repeat(2001)), FacebookFailure);
  await assert.rejects(provider.publishPhoto(pageToken, pageId, 'https://localhost/x.jpg', ''), error => error.getStatus() === 400);
  await assert.rejects(provider.publishPhoto(pageToken, pageId, 'https://example.com/x.jpg', 'x'.repeat(2201)), FacebookFailure);
  assert.equal(calls.length, 0);
  await assert.rejects(provider.posts(pageToken, pageId), FacebookFailure);
  await assert.rejects(provider.comments(pageToken, pageId, post), FacebookFailure);
  await assert.rejects(provider.posts(pageToken, pageId), FacebookFailure);
  assert.equal(calls.length, 3);
});

test('Missing or mismatched receipts and transport failures remain uncertain, with no retries or raw errors', async t => {
  const { provider, calls } = setup(t, [
    Response.json({ error: { code: 190, message: pageToken } }, { status: 400 }),
    new Error(pageToken), {}, { id: other + '_' + story }, { id: other, post_id: other + '_' + story },
  ]);
  simulateWriteApproval(t, provider);
  for (let i = 0; i < 5; i++) {
    const request = i === 4
      ? provider.publishPhoto(pageToken, pageId, 'https://images.example.com/news.jpg', '')
      : provider.replyComment(pageToken, pageId, post, comment, 'Hello');
    await assert.rejects(request, error => {
      assert.ok(error instanceof FacebookFailure);
      assert.equal(error.uncertain, i !== 0);
      assert.equal(error.code, i === 0 ? 190 : 0);
      assert.equal(error.message.includes(pageToken), false);
      return true;
    });
  }
  assert.equal(calls.length, 5);
});
