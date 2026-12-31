import {test, expect, type Page, type Locator} from '@playwright/test';

const workspace = '11111111-2222-4333-8444-555555555555';
const user = {id: '12345678-1234-4321-8234-123456789abc', email: 'page-team@example.com', role: 'authenticated'};
const east = '11111111-1111-4111-8111-111111111111';
const west = '22222222-2222-4222-8222-222222222222';
const base = `/v1/facebook/${workspace}`;
const westBase = `${base}/connections/${west}`;
const post = {
  id: '200001_300001', message: 'West studio reopening', createdTime: '2026-10-11T15:00:00Z',
  permalink: 'https://www.facebook.com/200001/posts/300001', reference: 'post-reference',
};
const comment = {
  id: '300001_400001', author: 'Avery', message: 'When do doors open?',
  createdTime: '2026-10-11T16:00:00Z', reference: 'comment-reference',
};
const commentsPath = `${westBase}/posts/${post.id}/comments`;
const replyPath = `${commentsPath}/${comment.id}/replies`;
const wrongPage = 'Share the same Facebook Page selected in Touchlumo.';

type Capabilities = {canPublishPosts?: boolean; canReplyToComments?: boolean};
type Options = {
  role: 'owner' | 'member' | 'viewer';
  connected?: boolean;
  replyStatus?: 'unknown' | 'completed';
  eastAccess?: Capabilities;
  westAccess?: Capabilities;
};

async function channels(page: Page, {role, connected = true, replyStatus = 'completed', eastAccess, westAccess}: Options) {
  const writes: {path: string; method: string; body: Record<string, unknown> | null}[] = [];
  const contentPages = new Set(connected ? [east, west] : []);
  const connections = [
    {id: east, display_name: 'East Studio', ...eastAccess},
    {id: west, display_name: 'West Studio', ...westAccess},
  ];
  let state = '';

  await page.context().route('**/*', async route => {
    const request = route.request();
    const {hostname, pathname: path, searchParams} = new URL(request.url());
    if (hostname === 'www.facebook.com') {
      return route.fulfill({headers: {'Cross-Origin-Opener-Policy': 'same-origin'}, contentType: 'text/html', body: 'Fixture sign-in'});
    }
    if (path.startsWith('/auth/v1/')) {
      const expires = Math.floor(Date.now() / 1000) + 3600;
      const payload = {sub: user.id, email: user.email, exp: expires, aud: 'authenticated', role: user.role};
      const token = ['eyJhbGciOiJIUzI1NiJ9', Buffer.from(JSON.stringify(payload)).toString('base64url'), 'fixture'].join('.');
      return route.fulfill({json: path.endsWith('/token')
        ? {access_token: token, refresh_token: 'fixture', expires_at: expires, expires_in: 3600, token_type: 'bearer', user}
        : user});
    }
    if (!path.startsWith('/v1/')) {
      if (hostname === 'localhost' || hostname === '127.0.0.1') return route.continue();
      return route.fulfill({body: ''});
    }
    const method = request.method();
    if (method !== 'GET') writes.push({path, method, body: request.postDataJSON()});
    if (path === '/v1/workspaces') return route.fulfill({json: [{id: workspace, name: 'Studio'}]});
    if (path.endsWith('/snapshot')) return route.fulfill({json: {
      members: [{user_id: user.id, email: user.email, role}], pipeline_stages: [], deals: [], tasks: [],
      contacts: [], messages: [], conversations: [], channel_connections: [],
    }});
    if (path.endsWith('/configuration')) {
      const facebook = path === base + '/configuration';
      return route.fulfill({json: {enabled: facebook, schemaReady: true, contentEnabled: facebook, role,
        connections: facebook ? connections.map(page => ({...page, channel: 'Facebook', status: 'connected',
          contentConnected: contentPages.has(page.id)})) : []}});
    }
    if (path === westBase + '/content/signup' && method === 'POST') {
      state = (state ? 'b' : 'a').repeat(64);
      return route.fulfill({json: {state, expiresIn: 600, url: 'https://www.facebook.com/v27.0/dialog/oauth?state=' + state}});
    }
    if (path === westBase + '/content/connect' && method === 'POST') {
      const {code, state: returned} = request.postDataJSON();
      if (code !== 'west-grant' || returned !== state) return route.fulfill({status: 400, json: {message: wrongPage}});
      contentPages.add(west);
      return route.fulfill({json: {contentConnected: true}});
    }
    if (path === westBase + '/content' && method === 'DELETE') {
      contentPages.delete(west);
      return route.fulfill({json: {contentConnected: false}});
    }
    if (path === westBase + '/posts' && method === 'GET') return route.fulfill({json: {rows: [post], after: null}});
    if (path === commentsPath && searchParams.get('reference') === post.reference && method === 'GET') {
      return route.fulfill({json: {rows: [comment], after: null}});
    }
    const reply = writes.find(write => write.path === replyPath);
    const operation = {id: reply?.body?.requestId, kind: 'reply', status: replyStatus, updated_at: '2026-10-11T17:00:00Z'};
    if (path === replyPath && method === 'POST') return route.fulfill({json: operation});
    if (path === westBase + '/operations' && method === 'GET') return route.fulfill({json: {rows: reply ? [operation] : []}});
    throw new Error('Unexpected request: ' + path);
  });

  await page.goto('/');
  await page.getByLabel('Email', {exact: true}).fill(user.email);
  await page.getByLabel('Password', {exact: true}).fill('fixture-password');
  await page.getByRole('button', {name: 'Sign in', exact: true}).click();
  await page.getByRole('button', {name: 'Channels', exact: true}).click();
  const card = page.getByRole('region', {name: 'Facebook Page connections'});
  const feed = page.getByRole('region', {name: 'Facebook posts and comments'});
  const composer = page.getByRole('region', {name: 'Create a photo post'});
  await expect(card.getByText('West Studio', {exact: true})).toBeVisible();
  return {card, feed, composer, writes};
}

async function authorize(page: Page, button: Locator, code: string) {
  const opened = page.waitForEvent('popup');
  await button.click();
  const popup = await opened;
  await popup.waitForURL('https://www.facebook.com/**');
  const callback = new URL('/facebook/callback', page.url());
  callback.searchParams.set('state', new URL(popup.url()).searchParams.get('state')!);
  callback.searchParams.set('code', code);
  await popup.goto(callback.href, {waitUntil: 'commit'});
}

async function confirmAction(page: Page, button: Locator, accept: boolean) {
  let prompt = '';
  page.once('dialog', dialog => {
    prompt = dialog.message();
    return accept ? dialog.accept() : dialog.dismiss();
  });
  await button.click();
  return prompt;
}

async function loadComments(feed: Locator) {
  await feed.getByRole('combobox', {name: 'Facebook Page'}).selectOption(west);
  await feed.getByRole('button', {name: 'Load Facebook posts'}).click();
  await feed.getByRole('button', {name: /West studio reopening/}).click();
  await expect(feed.getByRole('article').getByText(comment.message)).toBeVisible();
  await expect(feed.getByRole('link', {name: /View on Facebook/})).toHaveAttribute('href', post.permalink);
}

test('owners can enable read-only access for one Page and disable it without disconnecting Messenger', async ({page}) => {
  const {card, feed, composer, writes} = await channels(page, {
    role: 'owner', connected: false, westAccess: {canPublishPosts: false, canReplyToComments: false},
  });
  const enable = card.getByRole('button', {name: 'Enable posts and comments'});
  await expect(enable).toHaveCount(2);
  await expect(feed).toHaveCount(0);
  await expect(composer).toHaveCount(0);
  expect(writes).toEqual([]);

  await authorize(page, enable.last(), 'other-page-grant');
  await expect(card.getByRole('alert')).toHaveText(wrongPage);
  await expect(feed).toHaveCount(0);
  await expect(composer).toHaveCount(0);
  await authorize(page, enable.last(), 'west-grant');
  await expect(card.getByText('Facebook posts and comments enabled.')).toBeVisible();
  await expect(feed.getByRole('combobox')).toHaveValue(west);
  await expect(feed.getByRole('option')).toHaveCount(1);
  await expect(card.getByText(/read-only access/)).toBeVisible();
  await loadComments(feed);
  await expect(composer).toHaveCount(0);
  await expect(feed.getByRole('button', {name: 'Reply publicly'})).toHaveCount(0);
  await expect(feed.getByRole('textbox')).toHaveCount(0);
  expect(writes.map(write => write.path)).toEqual(['signup', 'connect', 'signup', 'connect'].map(action => westBase + '/content/' + action));
  expect(writes[3].body).toEqual({state: 'b'.repeat(64), code: 'west-grant'});

  const disable = card.getByRole('button', {name: 'Disable posts and comments'});
  expect(await confirmAction(page, disable, false)).toContain('West Studio');
  expect(writes).toHaveLength(4);
  await confirmAction(page, disable, true);
  await expect(card.getByText('Facebook posts and comments disabled.')).toBeVisible();
  await expect(enable).toHaveCount(2);
  await expect(card.getByRole('button', {name: 'Disconnect', exact: true})).toHaveCount(2);
  await expect(feed).toHaveCount(0);
  await expect(composer).toHaveCount(0);
  expect(writes).toHaveLength(5);
  expect(writes[4]).toMatchObject({method: 'DELETE', path: westBase + '/content'});
});

test('missing capabilities allow reading in English and Spanish without exposing owner writes', async ({page}) => {
  const {feed, composer, writes} = await channels(page, {role: 'owner'});
  await loadComments(feed);
  await expect(feed).toContainText('Comments are read-only here.');
  await expect(feed.getByRole('button', {name: 'Reply publicly'})).toHaveCount(0);
  await expect(composer).toHaveCount(0);
  await page.getByLabel('Language', {exact: true}).selectOption('es');
  const translated = page.getByRole('region', {name: 'Publicaciones y comentarios de Facebook'});
  await expect(translated).toContainText('Aquí solo puedes leer los comentarios.');
  await expect(translated.getByRole('link', {name: /Ver en Facebook/})).toHaveAttribute('href', post.permalink);
  await expect(translated.getByRole('article')).toContainText(comment.message);
  expect(writes).toEqual([]);
});

test('members can refresh read-only comments without inheriting reply access from another Page', async ({page}) => {
  const {feed, composer, writes} = await channels(page, {
    role: 'member', eastAccess: {canReplyToComments: true}, westAccess: {canReplyToComments: false},
  });
  await loadComments(feed);
  await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === commentsPath && response.ok()),
    feed.getByRole('button', {name: 'Refresh comments'}).click(),
  ]);
  await expect(feed.getByRole('article')).toContainText(comment.message);
  await expect(feed.getByRole('button', {name: 'Reply publicly'})).toHaveCount(0);
  await expect(composer).toHaveCount(0);
  expect(writes).toEqual([]);
});

test('owners see only publishable Pages in the composer and can reply on a different Page', async ({page}) => {
  const {feed, composer, writes} = await channels(page, {
    role: 'owner', eastAccess: {canPublishPosts: true}, westAccess: {canReplyToComments: true},
  });
  await expect(feed.getByRole('option')).toHaveCount(2);
  await loadComments(feed);
  await expect(feed.getByRole('button', {name: 'Reply publicly'})).toBeVisible();
  const destination = composer.getByLabel('Facebook destination');
  await expect(destination.getByRole('option', {name: 'East Studio'})).toHaveCount(1);
  await expect(destination.getByRole('option', {name: 'West Studio'})).toHaveCount(0);
  expect(writes).toEqual([]);
});

test('a member can reply publicly only after confirming the selected Page and full message', async ({page}) => {
  const {card, feed, composer, writes} = await channels(page, {role: 'member', westAccess: {canReplyToComments: true}});
  await loadComments(feed);
  await expect(card.getByRole('button')).toHaveCount(0);
  await expect(composer).toHaveCount(0);
  await feed.getByRole('button', {name: 'Reply publicly'}).click();
  const draft = feed.getByLabel('Public reply as West Studio');
  const publish = feed.getByRole('button', {name: 'Publish reply'});
  await expect(publish).toBeDisabled();
  const answer = 'Doors open at 9 am. See you there!';
  await draft.fill(' ' + answer + ' ');
  const prompt = await confirmAction(page, publish, false);
  expect(prompt).toContain('West Studio');
  expect(prompt).toContain(answer);
  await expect(draft).toHaveValue(' ' + answer + ' ');
  expect(writes).toEqual([]);

  expect(await confirmAction(page, publish, true)).toBe(prompt);
  await expect(feed.getByText('Reply published on Facebook.')).toBeVisible();
  await expect(draft).toHaveCount(0);
  expect(writes).toEqual([{path: replyPath, method: 'POST', body: {
    requestId: expect.stringMatching(/^[a-f0-9-]{36}$/), message: answer, reference: comment.reference, confirm: true,
  }}]);
});

test('an unconfirmed reply stays blocked across refreshes and recent activity never resends it', async ({page}) => {
  const {feed, writes} = await channels(page, {role: 'member', replyStatus: 'unknown', westAccess: {canReplyToComments: true}});
  await loadComments(feed);
  const reply = feed.getByRole('button', {name: 'Reply publicly'});
  await reply.click();
  await feed.getByLabel('Public reply as West Studio').fill('We open at 9 am.');
  const publish = feed.getByRole('button', {name: 'Publish reply'});
  await confirmAction(page, publish, true);
  await expect(feed.getByRole('alert')).toContainText('Reply unconfirmed');
  await expect(publish).toBeDisabled();
  await feed.getByRole('button', {name: 'Refresh comments'}).click();
  await expect(publish).toHaveCount(0);
  await expect(feed.getByText('Reply requested. Check recent activity for status.')).toBeVisible();
  await expect(reply).toHaveCount(0);
  await feed.getByRole('button', {name: 'Recent Facebook activity'}).click();
  await expect(feed.getByText('Public reply', {exact: true})).toBeVisible();
  await expect(feed.getByText(/^unknown$/i)).toBeVisible();
  expect(writes.map(write => write.path)).toEqual([replyPath]);
});

test('viewers can read comments and switch Pages without reply, publishing or connection controls', async ({page}) => {
  const {card, feed, composer, writes} = await channels(page, {
    role: 'viewer', westAccess: {canPublishPosts: true, canReplyToComments: true},
  });
  await loadComments(feed);
  await expect(feed.getByRole('button', {name: 'Reply publicly'})).toHaveCount(0);
  await expect(feed.getByRole('textbox')).toHaveCount(0);
  await expect(card.getByRole('button')).toHaveCount(0);
  await expect(composer).toHaveCount(0);
  await feed.getByRole('combobox', {name: 'Facebook Page'}).selectOption(east);
  await expect(feed.getByText(comment.message)).toHaveCount(0);
  await expect(feed.getByText(post.message)).toHaveCount(0);
  expect(writes).toEqual([]);
});
