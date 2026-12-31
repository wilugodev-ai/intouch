import {test, expect, type Page} from '@playwright/test';

const workspace = '88888888-8888-4888-8888-888888888888';
const facebookId = '11111111-1111-4111-8111-111111111111';
const secondPageId = '22222222-2222-4222-8222-222222222222';
const instagramId = '33333333-3333-4333-8333-333333333333';
const user = {id: '44444444-4444-4444-8444-444444444444', email: 'photo-owner@example.com', role: 'authenticated'};
const facebookPath = `/v1/facebook/${workspace}/connections/${secondPageId}`;
const instagramPath = `/v1/instagram/${workspace}/connections/${instagramId}`;
const photo = 'https://photos.example.net/preview.jpg';
const caption = 'Our new studio\nOpening Friday';
const roleName = 'Create a photo post';

async function fixture(page: Page, {role = 'owner', lostResponse = false, canPublishPosts = true} = {}) {
  const posts: {path: string; body: Record<string, unknown>}[] = [];
  const previews: string[] = [];
  const jpeg = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 640;
    return canvas.toDataURL('image/jpeg').split(',')[1];
  });
  const connection = (id: string, display_name: string) => ({id, display_name, status: 'connected', contentConnected: true});
  await page.context().route('**/*', async route => {
    const request = route.request();
    const {hostname, pathname: path} = new URL(request.url());
    if (request.url() === photo) {
      previews.push(request.headers().referer ?? '');
      return route.fulfill({body: Buffer.from(jpeg, 'base64'), contentType: 'image/jpeg'});
    }
    if (path.startsWith('/auth/v1/')) {
      const expires = Math.floor(Date.now() / 1000) + 3600;
      const token = Buffer.from(JSON.stringify({sub: user.id, email: user.email, exp: expires, aud: 'authenticated', role: user.role})).toString('base64url');
      return route.fulfill({json: path.endsWith('/token') ? {
        access_token: 'eyJhbGciOiJIUzI1NiJ9.' + token + '.fixture', refresh_token: 'fixture',
        expires_in: 3600, expires_at: expires, token_type: 'bearer', user,
      } : user});
    }
    if (!path.startsWith('/v1/')) {
      if (hostname === '127.0.0.1' || hostname === 'localhost') return route.continue();
      return route.fulfill({body: ''});
    }
    if (request.method() === 'POST') posts.push({path, body: request.postDataJSON()});
    if (path === '/v1/workspaces') return route.fulfill({json: [{id: workspace, name: 'Studio'}]});
    if (path.endsWith('/snapshot')) return route.fulfill({json: {
      members: [{user_id: user.id, email: user.email, role}], pipeline_stages: [], deals: [], tasks: [],
      contacts: [], messages: [], conversations: [], channel_connections: [],
    }});
    if (path.endsWith('/configuration')) {
      const instagram = path.includes('/instagram/');
      const facebook = path.includes('/facebook/');
      const connections = instagram ? [connection(instagramId, 'studio_ig')] :
        facebook ? [
          {...connection(facebookId, 'East Studio'), canPublishPosts: false},
          {...connection(secondPageId, 'West Studio'), canPublishPosts},
        ] : [];
      return route.fulfill({json: {enabled: instagram || facebook, messagingEnabled: instagram, schemaReady: true,
        role, contentEnabled: instagram || facebook, connections}});
    }
    if (path.endsWith('/content-access')) return route.fulfill({json: {role, scopes: ['instagram_business_content_publish']}});
    if (path.endsWith('/operations') || path.endsWith('/posts') || path.endsWith('/media')) {
      const published = posts.find(item => item.path === facebookPath + '/photos');
      const rows = path === facebookPath + '/operations' && published
        ? [{id: published.body.requestId, kind: 'photo', status: 'completed'}] : [];
      return route.fulfill({json: {rows, after: null, next: null}});
    }
    if (path === facebookPath + '/photos' && lostResponse) return route.abort();
    if (path === facebookPath + '/photos' || path === instagramPath + '/photos') {
      const status = path.startsWith(facebookPath) ? 'failed' : 'processing';
      return route.fulfill({json: {id: request.postDataJSON().requestId, kind: 'photo', status}});
    }
    const preparation = posts.find(item => item.path === instagramPath + '/photos');
    if (preparation && path.startsWith(`${instagramPath}/operations/${preparation.body.requestId}/`)) {
      const status = path.endsWith('/check') ? 'ready' : 'completed';
      return route.fulfill({json: {id: preparation.body.requestId, kind: 'photo', status}});
    }
    throw new Error('Unexpected request: ' + path);
  });

  await page.goto('/');
  await page.getByLabel('Email', {exact: true}).fill(user.email);
  await page.getByLabel('Password', {exact: true}).fill('fixture-password');
  await page.getByRole('button', {name: 'Sign in', exact: true}).click();
  await page.getByRole('button', {name: 'Channels', exact: true}).click();
  const composer = page.getByRole('region', {name: roleName});
  return {composer, posts, previews};
}

test('a shared post prepares only Instagram, confirms both destinations and reports partial success', async ({page}) => {
  const {composer, posts, previews} = await fixture(page);
  await composer.getByLabel('Instagram destination').selectOption(instagramId);
  await expect(composer.getByLabel('Facebook destination').getByRole('option', {name: 'East Studio'})).toHaveCount(0);
  await composer.getByLabel('Facebook destination').selectOption(secondPageId);
  await composer.getByLabel('Post caption').fill(caption);
  const input = composer.getByLabel('Photo URL', {exact: true});
  const load = composer.getByRole('button', {name: 'Load preview'});
  for (const url of ['http://photos.example.net/img.jpg', 'https://localhost/f', 'https://127.0.0.1/img', 'https://user:pw@photos.example.net/img.jpg']) {
    await input.fill(url);
    await expect(load).toBeDisabled();
  }
  await input.fill(photo);
  expect(previews).toEqual([]);
  await load.click();
  await composer.getByRole('button', {name: 'Prepare post'}).click();
  expect(previews).toEqual(['']);
  await expect(composer.getByRole('button', {name: 'Review post'})).toBeDisabled();
  await composer.getByRole('button', {name: 'Check Instagram status'}).click();
  await composer.getByRole('button', {name: 'Review post'}).click();
  await expect(composer.getByText('West Studio', {exact: true})).toBeVisible();
  await expect(composer.getByText('@studio_ig', {exact: true})).toBeVisible();
  await expect(composer.getByText('Our new studio Opening Friday', {exact: true})).toBeVisible();
  await expect(input).toHaveCount(0);
  expect(posts).toHaveLength(2);
  const requestId = posts[0].body.requestId;
  expect(posts[0]).toEqual({path: instagramPath + '/photos', body: {requestId, imageUrl: photo, caption, altText: ''}});
  expect(posts[1].path).toBe(`${instagramPath}/operations/${requestId}/check`);
  await composer.getByRole('button', {name: 'Confirm publication'}).click();
  await expect(composer.getByText('Published', {exact: true})).toBeVisible();
  await expect(composer.getByText('Failed', {exact: true})).toBeVisible();
  await expect(composer.getByRole('button', {name: 'Confirm publication'})).toHaveCount(0);
  expect(posts).toHaveLength(4);
  expect(posts).toContainEqual({path: `${instagramPath}/operations/${requestId}/publish`, body: {confirm: true}});
  const fb = posts.find(item => item.path === facebookPath + '/photos');
  expect(fb?.body).toEqual({requestId: expect.any(String), photoUrl: photo, caption, confirm: true});
  expect(fb?.body.requestId).not.toBe(requestId);
  await composer.getByRole('button', {name: 'New post'}).click();
  await expect(composer.getByLabel('Facebook destination')).toHaveValue('');
  await expect(composer.getByLabel('Instagram destination')).toHaveValue('');
});

test('Facebook-only confirmation can be cancelled, and a lost response is checked without reposting', async ({page}) => {
  const {composer, posts} = await fixture(page, {lostResponse: true});
  await composer.getByLabel('Instagram destination').selectOption('');
  await composer.getByLabel('Facebook destination').selectOption(secondPageId);
  await composer.getByLabel('Photo URL', {exact: true}).fill(photo);
  await composer.getByRole('button', {name: 'Load preview'}).click();
  await composer.getByRole('button', {name: 'Review post'}).click();
  await composer.getByRole('button', {name: 'Edit draft'}).click();
  expect(posts).toEqual([]);
  await composer.getByLabel('Post caption').fill(caption);
  await composer.getByRole('button', {name: 'Review post'}).click();
  await composer.getByRole('button', {name: 'Confirm publication'}).click();
  await expect(composer.getByText('Result unconfirmed')).toBeVisible();
  await composer.getByRole('button', {name: 'Check Facebook status'}).click();
  await expect(composer.getByText('Published', {exact: true})).toBeVisible();
  expect(posts.map(post => post.path)).toEqual([facebookPath + '/photos']);
});

test('Instagram-only photo preparation works on mobile with no Facebook requests to publish', async ({page}) => {
  const {composer, posts} = await fixture(page);
  await page.setViewportSize({width: 375, height: 812});
  await composer.getByLabel('Instagram destination').selectOption(instagramId);
  await composer.getByLabel('Photo URL', {exact: true}).fill(photo);
  await composer.getByRole('button', {name: 'Load preview'}).click();
  await composer.getByRole('button', {name: 'Prepare post'}).click();
  await composer.getByRole('button', {name: 'Check Instagram status'}).click();
  await composer.getByRole('button', {name: 'Review post'}).click();
  await composer.getByRole('button', {name: 'Confirm publication'}).click();
  await expect(composer.getByText('Published', {exact: true})).toBeVisible();
  expect(await composer.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  expect(posts).toHaveLength(3);
  expect(posts.every(post => post.path.startsWith(instagramPath))).toBe(true);
});

test('read-only Facebook Pages leave Instagram publishing available in its own panel', async ({page}) => {
  const {composer, posts} = await fixture(page, {canPublishPosts: false});
  await expect(page.getByRole('region', {name: 'Facebook posts and comments'})).toBeVisible();
  const instagram = page.getByRole('region', {name: 'Instagram content tools'});
  await instagram.getByRole('button', {name: 'Publish a photo', exact: true}).click();
  await expect(instagram.getByRole('button', {name: 'Choose photo', exact: true})).toBeEnabled();
  await expect(composer).toHaveCount(0);
  expect(posts).toEqual([]);
});

test('members have no shared composer', async ({page}) => {
  const {composer, posts} = await fixture(page, {role: 'member'});
  await expect(page.getByRole('region', {name: 'Facebook Page connections'}).getByText('East Studio', {exact: true})).toBeVisible();
  await expect(composer).toHaveCount(0);
  expect(posts).toEqual([]);
});
