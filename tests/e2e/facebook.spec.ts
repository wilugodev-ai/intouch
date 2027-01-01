import {expect, test, type Page} from '@playwright/test';

const workspace = '11111111-1111-4111-8111-111111111111';
const thread = '22222222-2222-4222-8222-222222222222';
const contactId = '55555555-5555-4555-8555-555555555555';
const user = {id: '33333333-3333-4333-8333-333333333333', email: 'messenger@example.com', role: 'authenticated'};
const state = 'a'.repeat(64);
const base = `/v1/facebook/${workspace}`;
const pages = [{id: '100000001', name: 'East Studio'}, {id: '100000002', name: 'West Studio'}];
const connection = {id: '44444444-4444-4444-8444-444444444444', channel: 'Facebook', display_name: 'West Studio', status: 'connected'};

// Keep Facebook, Supabase and the API local to this test. Use the actual return route.
async function mockMessenger(page: Page, {role = 'owner', enabled = true, connected = false, canReply = true,
  sender = {name: 'Avery', inbound: '2026-12-18T12:00:00Z'}} = {}) {
  const writes: {path: string; body: Record<string, unknown>}[] = [];
  await page.context().route('**/*', async route => {
    const request = route.request();
    const {pathname: path, hostname} = new URL(request.url());
    if (hostname === 'www.facebook.com') {
      return route.fulfill({contentType: 'text/html', headers: {'Cross-Origin-Opener-Policy': 'same-origin'}, body: 'Fixture sign-in'});
    }
    if (path.startsWith('/auth/v1/')) {
      const expires = Math.floor(Date.now() / 1000) + 3600;
      const payload = {sub: user.id, email: user.email, exp: expires, aud: 'authenticated', role: user.role};
      const token = ['eyJhbGciOiJIUzI1NiJ9', Buffer.from(JSON.stringify(payload)).toString('base64url'), 'fixture'].join('.');
      return route.fulfill({json: path.endsWith('/token')
        ? {access_token: token, refresh_token: 'fixture', expires_in: 3600, expires_at: expires, token_type: 'bearer', user}
        : user});
    }
    if (!path.startsWith('/v1/')) {
      if (hostname === '127.0.0.1' || hostname === 'localhost') return route.continue();
      return route.fulfill({body: ''});
    }
    if (request.method() !== 'GET') writes.push({path, body: request.postDataJSON()});
    const contacts = [{id: contactId, name: sender.name, tags: [], status: 'Customer', preferred_channel: 'none'}];
    const conversations = [{id: thread, contact_id: contactId, connection_id: connection.id, status: 'Open',
      external_participant: participant, last_inbound_at: sender.inbound, contact: contacts[0]}];
    if (path === '/v1/workspaces') return route.fulfill({json: [{id: workspace, name: 'Studio'}]});
    if (path.endsWith('/profile')) return route.fulfill({json: {
      contact: contacts[0], counts: {openTasks: 0, deals: 0, quotes: 0, appointments: 0, tickets: 0},
    }});
    if (path.includes('/consent/')) return route.fulfill({json: {current: {}, events: []}});
    if (path.endsWith('/snapshot')) return route.fulfill({json: {
      members: [{user_id: user.id, email: user.email, role}], pipeline_stages: [], deals: [], tasks: [], messages: [],
      contacts, conversations: connected ? conversations : [], channel_connections: connected ? [connection] : [],
    }});
    if (path.endsWith('/configuration')) {
      const messenger = path.startsWith(base);
      return route.fulfill({json: {enabled: messenger && enabled, schemaReady: true, role, connections: messenger && connected ? [connection] : []}});
    }
    if (path === base + '/signup') return route.fulfill({json: {state, url: 'https://www.facebook.com/v27.0/dialog/oauth?state=' + state, expiresIn: 600}});
    if (path === base + '/connect') return route.fulfill({json: {selectionId: 'selection', pages, expiresIn: 600}});
    if (path === base + '/select') {
      connected = true;
      return route.fulfill({json: {id: connection.id}});
    }
    if (path === base + '/connections/' + connection.id && request.method() === 'DELETE') {
      connected = false;
      return route.fulfill({json: {success: true}});
    }
    if (path === base + '/conversations') return route.fulfill({json: {rows: conversations, total: 1}});
    if (path === `/v1/whatsapp/${workspace}/conversations`) return route.fulfill({json: {rows: [], total: 0}});
    if (path === base + '/conversations/' + thread + '/messages') {
      if (request.method() === 'POST') {
        const first = writes.filter(write => write.path === path).length === 1;
        return route.fulfill({json: {delivery_status: first ? 'unknown' : 'accepted'}});
      }
      const rows = [{id: 'incoming', direction: 'inbound', created_at: new Date().toISOString(), body: 'Can I book a lesson?'}];
      return route.fulfill({json: {rows, total: 1, canReply}});
    }
    throw new Error('Unexpected request: ' + path);
  });
  return writes;
}

async function signIn(page: Page, options?: Parameters<typeof mockMessenger>[1]) {
  const writes = await mockMessenger(page, options);
  await page.goto('/');
  await page.getByLabel('Email', {exact: true}).fill(user.email);
  await page.getByLabel('Password', {exact: true}).fill('fixture-password');
  await page.getByRole('button', {name: 'Sign in', exact: true}).click();
  await expect(page.getByRole('heading', {name: 'A little closer. Every day.'})).toBeVisible();
  return writes;
}

const participant = '12000000000001234';
const placeholder = 'Facebook user ' + participant;

test('a new owner creates a first workspace, connects a read-only Page and replies privately in Messenger', async ({page}) => {
  const writes = await mockMessenger(page, {sender: {name: 'Avery', inbound: new Date().toISOString()}});
  const business = {id: workspace, name: 'New studio'};
  const content = base + '/connections/' + connection.id;
  const contentState = 'c'.repeat(64);
  const post = {id: pages[1].id + '_300001', message: 'Studio opening', reference: 'post-ref',
    createdTime: new Date().toISOString(), permalink: 'https://www.facebook.com/' + pages[1].id + '/posts/300001'};
  const messages = base + '/conversations/' + thread + '/messages';
  let created = false;
  let reading = false;

  // Override only this owner's first-run responses. All other traffic uses the intercepted fixture above.
  await page.route('**/v1/**', async route => {
    const request = route.request();
    const {pathname: path, searchParams} = new URL(request.url());
    const posting = request.method() === 'POST';
    if (path === '/v1/workspaces') {
      if (!posting) return route.fulfill({json: created ? [business] : []});
      writes.push({path, body: request.postDataJSON()});
      created = true;
      return route.fulfill({json: {id: workspace}});
    }
    if (path === base + '/configuration') {
      const selected = writes.some(item => item.path === base + '/select' && item.body.pageId === pages[1].id);
      return route.fulfill({json: {enabled: true, schemaReady: true, contentEnabled: true, role: 'owner',
        connections: selected ? [{...connection, contentConnected: reading, canPublishPosts: false, canReplyToComments: false}] : []}});
    }
    if (posting && path === content + '/content/signup') {
      writes.push({path, body: request.postDataJSON()});
      return route.fulfill({json: {state: contentState, url: 'https://www.facebook.com/v27.0/dialog/oauth?state=' + contentState}});
    }
    if (posting && path === content + '/content/connect') {
      writes.push({path, body: request.postDataJSON()});
      reading = true;
      return route.fulfill({json: {contentConnected: true}});
    }
    if (reading && request.method() === 'GET' && path === content + '/posts') {
      return route.fulfill({json: {rows: [post], after: null}});
    }
    if (reading && request.method() === 'GET' && path === content + '/posts/' + post.id + '/comments') {
      expect(searchParams.get('reference')).toBe(post.reference);
      return route.fulfill({json: {rows: [{id: '300001_400001', author: 'Casey', message: 'When do you open?',
        createdTime: post.createdTime, reference: 'comment-ref'}], after: null}});
    }
    if (posting && path === messages) {
      writes.push({path, body: request.postDataJSON()});
      return route.fulfill({json: {delivery_status: 'accepted'}});
    }
    return route.fallback();
  });

  await page.goto('/');
  await page.getByRole('button', {name: 'New here? Create an account'}).click();
  const credentials = async () => {
    await page.getByLabel('Email', {exact: true}).fill(user.email);
    await page.getByLabel('Password', {exact: true}).fill('fixture-password');
  };
  await credentials();
  const signup = page.waitForRequest(request => new URL(request.url()).pathname === '/auth/v1/signup');
  await page.getByRole('button', {name: 'Create account', exact: true}).click();
  expect((await signup).postDataJSON().email).toBe(user.email);
  await expect(page.getByText('Check your email to confirm your account, then sign in.')).toBeVisible();
  // The intercepted password login represents an account after email confirmation.
  await credentials();
  await page.getByRole('button', {name: 'Sign in', exact: true}).click();
  await page.getByRole('button', {name: 'Create workspace', exact: true}).click();
  await page.getByLabel('Business name').fill(business.name);
  await page.getByRole('dialog').getByRole('button', {name: 'Create workspace'}).click();
  await expect(page.getByLabel('Current workspace')).toHaveValue(workspace);
  await page.getByRole('button', {name: 'Channels', exact: true}).click();

  async function authorize(name: string, code: string) {
    const opened = page.waitForEvent('popup');
    await page.getByRole('button', {name, exact: true}).click();
    const popup = await opened;
    await popup.waitForURL('https://www.facebook.com/**');
    const callback = new URL('/facebook/callback', page.url());
    callback.searchParams.set('state', new URL(popup.url()).searchParams.get('state')!);
    callback.searchParams.set('code', code);
    await popup.goto(callback.href, {waitUntil: 'commit'});
  }
  await authorize('Connect Facebook Page', 'messenger-code');
  await page.getByLabel('Page for this workspace').selectOption(pages[1].id);
  await page.getByRole('button', {name: 'Connect selected Page'}).click();
  await authorize('Enable posts and comments', 'read-code');
  await expect(page.getByText('Facebook posts and comments enabled.')).toBeVisible();
  await page.reload();
  await expect(page.getByLabel('Current workspace')).toHaveValue(workspace);
  await page.getByRole('button', {name: 'Channels', exact: true}).click();
  const feed = page.getByRole('region', {name: 'Facebook posts and comments'});
  await expect(feed.getByRole('option')).toHaveText([pages[1].name]);
  await feed.getByRole('button', {name: 'Load Facebook posts'}).click();
  await feed.getByRole('button', {name: /Studio opening/}).click();
  await expect(feed.getByRole('article')).toContainText('When do you open?');
  await expect(feed.getByRole('link', {name: /View on Facebook/})).toHaveAttribute('href', post.permalink);
  await expect(feed.getByRole('button', {name: 'Reply publicly'})).toHaveCount(0);
  await expect(page.getByRole('region', {name: 'Create a photo post'})).toHaveCount(0);

  await page.getByRole('button', {name: /^Inbox/}).click();
  await page.getByRole('button', {name: 'Messenger', exact: true}).click();
  const inbox = page.getByRole('region', {name: 'Messenger inbox'});
  await inbox.getByRole('button', {name: /Avery/}).click();
  await expect(inbox).toContainText('Can I book a lesson?');
  await expect(inbox).toContainText(pages[1].name);
  const reply = 'Yes, we have a spot tomorrow.';
  await inbox.getByLabel('Messenger reply').fill(reply);
  await inbox.getByRole('button', {name: 'Send reply'}).click();
  await expect(inbox.getByText('Messenger accepted the reply.')).toBeVisible();
  expect(writes).toEqual([
    {path: '/v1/workspaces', body: {name: business.name}},
    {path: base + '/signup', body: null},
    {path: base + '/connect', body: {state, code: 'messenger-code'}},
    {path: base + '/select', body: {selectionId: 'selection', pageId: pages[1].id}},
    {path: content + '/content/signup', body: null},
    {path: content + '/content/connect', body: {state: contentState, code: 'read-code'}},
    {path: messages, body: {body: reply, requestId: expect.any(String)}},
  ]);
});

async function openMessenger(page: Page) {
  await page.getByRole('button', {name: /^Inbox/}).click();
  await page.getByRole('button', {name: 'Messenger', exact: true}).click();
  const inbox = page.getByRole('region', {name: 'Messenger inbox'});
  await inbox.getByRole('button', {name: /Messenger contact/}).click();
  await expect(inbox.getByText('Can I book a lesson?')).toBeVisible();
  await expect(inbox).not.toContainText(participant);
  return inbox;
}

test('Messenger resolves an older placeholder without delaying the conversation or losing a draft', async ({page}) => {
  const sender = {name: placeholder, inbound: '2026-12-18T12:00:00Z'};
  await signIn(page, {connected: true, role: 'member', sender});
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  const lookups: unknown[] = [];
  await page.route('**' + base + '/contact-names', async route => {
    lookups.push([route.request().method(), route.request().postDataJSON()]);
    await ready;
    sender.name = 'Avery Núñez';
    await route.fulfill({json: {updated: 1}});
  });
  const inbox = await openMessenger(page);
  await expect(inbox.getByText('Messenger conversation', {exact: true})).toBeVisible();
  await inbox.getByLabel('Messenger reply').fill('Checking availability.');
  release();
  await expect(inbox.getByText('Avery Núñez', {exact: true})).toHaveCount(2);
  await expect(inbox.getByLabel('Messenger reply')).toHaveValue('Checking availability.');
  expect(lookups).toEqual([['POST', {threads: [thread]}]]);
});

test('an unavailable name keeps Messenger usable and a new inbound message allows another lookup', async ({page}) => {
  const sender = {name: placeholder, inbound: '2026-12-18T12:00:00Z'};
  await signIn(page, {connected: true, sender});
  let attempts = 0;
  await page.route('**' + base + '/contact-names', async route => {
    attempts++;
    await route.fulfill({status: 503, json: {message: 'Profile unavailable'}});
  });
  const inbox = await openMessenger(page);
  await expect.poll(() => attempts).toBe(1);
  const refresh = async () => {
    const check = page.waitForResponse(response => new URL(response.url()).pathname === base + '/conversations');
    await inbox.getByRole('button', {name: 'Refresh messages'}).click();
    await check;
  };
  await refresh();
  await expect(inbox.getByLabel('Messenger reply')).toBeEnabled();
  await expect(inbox).not.toContainText('Profile unavailable');
  expect(attempts).toBe(1);
  sender.inbound = '2026-12-19T12:00:00Z';
  await refresh();
  await expect.poll(() => attempts).toBe(2);
  await page.getByLabel('Language', {exact: true}).selectOption('es');
  const spanish = page.getByRole('region', {name: 'Bandeja de Messenger'});
  await expect(spanish.getByText('Contacto de Messenger', {exact: true})).toBeVisible();
  await expect(spanish.getByText('Conversación de Messenger', {exact: true})).toBeVisible();
  await expect(spanish).not.toContainText(participant);
});

test('viewers can read a Messenger placeholder thread without triggering a name lookup', async ({page}) => {
  const writes = await signIn(page, {connected: true, role: 'viewer', sender: {name: placeholder, inbound: '2026-12-18T12:00:00Z'}});
  await openMessenger(page);
  expect(writes).toHaveLength(0);
});

test('Messenger connects only the chosen Page, checks OAuth state, retries a reply safely and disconnects', async ({page}) => {
  const writes = await signIn(page);
  await page.getByRole('button', {name: 'Channels', exact: true}).click();
  const opened = page.waitForEvent('popup');
  await page.getByRole('button', {name: 'Connect Facebook Page'}).click();
  const popup = await opened;
  await popup.waitForURL('https://www.facebook.com/**');
  const callback = new URL('/facebook/callback', page.url());
  callback.searchParams.set('state', 'b'.repeat(64));
  callback.searchParams.set('code', 'wrong');
  await popup.goto(callback.href);
  await expect(popup.getByText('Returning to Touchlumo...')).toBeVisible();
  await expect(page.getByRole('button', {name: 'Cancel connection'})).toBeVisible();
  expect(writes.map(write => write.path)).toEqual([base + '/signup']);
  callback.searchParams.set('state', state);
  callback.searchParams.set('code', 'fixture-code');
  await popup.goto(callback.href);
  const select = page.getByRole('button', {name: 'Connect selected Page'});
  await expect(select).toBeDisabled();
  expect(writes[1]).toEqual({path: base + '/connect', body: {state, code: 'fixture-code'}});
  await page.getByLabel('Page for this workspace').selectOption(pages[1].id);
  await select.click();
  await expect(page.getByText('Facebook Page connected.', {exact: true})).toBeVisible();
  expect(writes[2]).toEqual({path: base + '/select', body: {selectionId: 'selection', pageId: pages[1].id}});
  await page.getByRole('button', {name: /^Inbox/}).click();
  await page.getByRole('button', {name: 'Messenger', exact: true}).click();
  await page.getByRole('button', {name: /Avery/}).click();
  await expect(page.getByText('Can I book a lesson?')).toBeVisible();
  await page.getByLabel('Messenger reply').fill('Yes, we have an opening tomorrow.');
  const send = page.getByRole('button', {name: 'Send reply'});
  await send.click();
  await expect(page.getByText(/Delivery is not confirmed/)).toBeVisible();
  await send.click();
  await expect(page.getByText('Messenger accepted the reply.')).toBeVisible();
  expect(writes[3].body.requestId).toBeTruthy();
  expect(writes[4]).toEqual(writes[3]);
  await page.setViewportSize({width: 375, height: 820});
  await expect(page.getByRole('button', {name: 'Back to conversations'})).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.setViewportSize({width: 1280, height: 820});
  await page.getByRole('button', {name: 'Channels', exact: true}).click();
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('region', {name: 'Facebook Page connections'}).getByRole('button', {name: 'Disconnect'}).click();
  await expect(page.getByText('Facebook Page disconnected.')).toBeVisible();
  expect(writes.at(-1)?.path).toBe(base + '/connections/' + connection.id);
});

test('viewers open recent Facebook conversations in Messenger with no connection or reply controls', async ({page}) => {
  const writes = await signIn(page, {role: 'viewer', connected: true});
  await page.getByRole('button', {name: /Avery/}).click();
  await expect(page.getByRole('region', {name: 'Messenger inbox'}).getByText('Can I book a lesson?')).toBeVisible();
  await expect(page.getByLabel('Messenger reply')).toHaveCount(0);
  await page.getByRole('button', {name: 'Channels', exact: true}).click();
  const card = page.getByRole('region', {name: 'Facebook Page connections'});
  await expect(card.getByText('West Studio')).toBeVisible();
  await expect(card.getByRole('button')).toHaveCount(0);
  expect(writes).toHaveLength(0);
});

test('Spanish owner sees disabled setup and can still read a closed thread', async ({page}) => {
  const writes = await signIn(page, {enabled: false, connected: true, canReply: false});
  await page.getByRole('button', {name: /Avery/}).click();
  await expect(page.getByText('Can I book a lesson?')).toBeVisible();
  await page.getByLabel('Language', {exact: true}).selectOption('es');
  await expect(page.getByLabel('Respuesta de Messenger')).toBeDisabled();
  await page.getByRole('button', {name: 'Canales', exact: true}).click();
  await expect(page.getByText(/Pide a soporte de Touchlumo/)).toBeVisible();
  await expect(page.getByRole('button', {name: /Conectar página de Facebook/})).toHaveCount(0);
  expect(writes).toHaveLength(0);
});

test('a customer page requests only that customer’s Messenger conversations and honors a closed reply window', async ({page}) => {
  const writes = await signIn(page, {role: 'member', connected: true, canReply: false});
  await page.goto(`/customers/${workspace}/${contactId}`);
  const request = page.waitForRequest(req => new URL(req.url()).pathname === base + '/conversations');
  await page.getByRole('button', {name: 'Messenger', exact: true}).click();
  expect(new URL((await request).url()).searchParams.get('contact')).toBe(contactId);
  await page.getByRole('button', {name: /Avery/}).click();
  await expect(page.getByText('Can I book a lesson?')).toBeVisible();
  await expect(page.getByLabel('Messenger reply')).toBeDisabled();
  expect(writes).toHaveLength(0);
});
