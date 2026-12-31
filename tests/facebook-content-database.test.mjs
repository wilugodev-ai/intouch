import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

const state = () => randomBytes(32).toString('hex');
const seal = () => [12, 16, 64].map(n => randomBytes(n).toString('base64url')).join('.');
const pageId = '123456789';
const messengerUser = '234567890';
const contentUser = '345678901';

async function fixture(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create schema auth;
    create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz);
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid
    $$;
    grant usage on schema auth to authenticated;
    grant execute on function auth.uid() to authenticated;
  `);
  const directory = new URL('../supabase/migrations/', import.meta.url);
  for (const name of (await readdir(directory)).filter(name => name.endsWith('.sql')).sort()) {
    await db.exec(await readFile(new URL(name, directory), 'utf8'));
  }
  async function role(name, user = '') {
    await db.exec('reset role');
    await db.query("select set_config('request.jwt.claim.sub',$1,false)", [user]);
    await db.query("select set_config('request.jwt.claims',$1,false)", [JSON.stringify({ role: name, sub: user })]);
    await db.exec('set role ' + name);
  }
  async function sql(query, values = []) {
    await db.exec('reset role');
    return (await db.query(query, values)).rows;
  }
  async function business() {
    const user = randomUUID();
    await sql('insert into auth.users(id) values($1)', [user]);
    await role('authenticated', user);
    const [{ workspace }] = (await db.query("select public.create_workspace('Company') workspace")).rows;
    return { workspace, user };
  }
  const first = await business();
  const other = await business();
  const viewer = randomUUID();
  const member = randomUUID();
  for (const [user, access] of [[viewer, 'viewer'], [member, 'member']]) {
    await sql('insert into auth.users(id) values($1)', [user]);
    await sql('insert into public.workspace_members(workspace_id,user_id,role) values($1,$2,$3)',
      [first.workspace, user, access]);
  }
  async function rpc(name, action, payload = {}) {
    await role('service_role');
    const response = await db.query('select public.' + name + '($1,$2::jsonb) as result', [action, JSON.stringify(payload)]);
    return response.rows[0].result;
  }
  const messenger = (action, payload) => rpc('facebook_server', action, payload);
  const content = (action, payload) => rpc('facebook_content_server', action, payload);

  async function connect(ctx = first, page = pageId) {
    const attempt = { ...ctx, state_hash: state() };
    await messenger('begin', attempt);
    await messenger('consume', attempt);
    const selection = randomUUID();
    await messenger('prepare', { ...attempt, selection_id: selection, provider_user_id: messengerUser,
      encrypted_token: seal(), pages: [{ id: page, name: 'My Page' }] });
    const authorization_id = randomUUID();
    const cc = await messenger('bind', { ...ctx, selection, authorization_id, page_id: page, encrypted_token: seal() });
    const actor = { ...ctx, connection: cc.id };
    await messenger('activate', { ...actor, authorization_id });
    return actor;
  }
  const owner = await connect();
  async function begin(ctx = owner) {
    const attempt = { ...ctx, state_hash: state() };
    assert.equal(await content('begin', attempt), true);
    return attempt;
  }
  async function prepare(ctx = owner) {
    const attempt = await begin(ctx);
    const grant = await content('consume', attempt);
    return { ...attempt, ...grant, provider_user_id: contentUser, encrypted_token: seal(), expires_at: null };
  }
  async function authorize(ctx = owner) {
    const grant = await prepare(ctx);
    const bound = await content('bind', grant);
    return { ...ctx, authorization_id: bound.authorization_id };
  }
  return { db, role, sql, first, other, member, viewer, messenger, content, owner, connect, begin, prepare, authorize };
}

test('Page content access is private, owner-managed, short-lived during signup and isolated from Messenger', async t => {
  const f = await fixture(t);
  const before = await f.messenger('credential', f.owner);
  assert.deepEqual(await f.content('health'), { ready: true });
  for (const role of ['anon', 'authenticated', 'service_role']) {
    await f.role(role, f.owner.user);
    if (role !== 'service_role') {
      await assert.rejects(f.db.query("select public.facebook_content_server('health')"), /permission denied/);
    }
    for (const table of ['facebook_content_credentials', 'facebook_content_signup', 'facebook_content_operations']) {
      await assert.rejects(f.db.query('select * from private.' + table), /permission denied/);
    }
  }
  await f.role('service_role');
  await f.db.query("select set_config('request.jwt.claims','{}',false)");
  await assert.rejects(f.db.query("select public.facebook_content_server('health')"), /Server authorization required/);
  for (const user of [f.member, f.viewer]) {
    await assert.rejects(f.begin({ ...f.owner, user }), /owners/);
    await assert.rejects(f.content('disconnect', { ...f.owner, user }), /owners/);
  }
  await assert.rejects(f.content('active', { ...f.first, user: f.other.user }), /membership/);
  await assert.rejects(f.begin({ ...f.owner, ...f.other }), /Page not found/);
  const first = await f.begin();
  const second = await f.begin();
  await assert.rejects(f.content('consume', first), /expired/);
  await f.sql("update private.facebook_content_signup set created_at=now()-interval '11 minutes'");
  await assert.rejects(f.content('consume', second), /expired/);
  const stale = await f.prepare();
  const grant = await f.prepare();
  assert.equal(grant.page_id, pageId);
  assert.equal(grant.authorization_id, before.authorization_id);
  await assert.rejects(f.content('consume', grant), /already used/);
  await assert.rejects(f.content('bind', stale), /expired/);
  for (const invalid of [{ page_id: '987654321' }, { authorization_id: randomUUID() },
    { encrypted_token: 'plaintext' }, { expires_at: new Date(Date.now() - 60000).toISOString() }]) {
    await assert.rejects(f.content('bind', { ...grant, ...invalid }), /changed|constraint|Invalid/);
  }
  const bound = await f.content('bind', grant);
  assert.notEqual(bound.authorization_id, before.authorization_id);
  assert.deepEqual(Object.keys(bound).sort(), ['authorization_id', 'page_id']);
  await assert.rejects(f.content('bind', grant), /already used/);
  const ctx = await f.content('context', f.owner);
  assert.deepEqual(ctx, { ...bound, encrypted_token: grant.encrypted_token });
  assert.deepEqual(await f.content('active', { ...f.owner, user: f.viewer }), [f.owner.connection]);
  assert.deepEqual(await f.content('active', f.other), []);
  await assert.rejects(f.content('context', { ...f.owner, ...f.other }), /Page not found/);
  const renewed = await f.authorize();
  await assert.rejects(f.content('context', { ...f.owner, ...bound }), /authorization changed/);
  assert.deepEqual(await f.content('reauthorize', { ...f.owner, ...bound }), { updated: false });
  assert.deepEqual(await f.content('reauthorize', renewed), { updated: true });
  assert.deepEqual(await f.content('active', f.owner), []);
  await f.authorize();
  const pending = await f.prepare();
  await f.content('disconnect', f.owner);
  await assert.rejects(f.content('bind', pending), /expired/);
  assert.deepEqual(await f.messenger('credential', f.owner), before);
  assert.deepEqual(await f.content('active', f.owner), []);
});

test('Messenger rotation, deletion, revoked grants and expiry invalidate the matching content authorization', async t => {
  const f = await fixture(t);
  await f.authorize();
  const old = await f.prepare();
  await f.connect();
  assert.deepEqual(await f.content('active', f.owner), []);
  await assert.rejects(f.content('bind', old), /changed/);
  await f.authorize();
  const pending = await f.prepare();
  await f.messenger('deauthorize', { user_id: contentUser });
  await assert.rejects(f.content('context', f.owner), /Reconnect/);
  await assert.rejects(f.content('bind', pending), /expired/);
  assert.deepEqual(await f.messenger('active', f.owner), [f.owner.connection]);
  await f.authorize();
  await f.messenger('deauthorize', { user_id: contentUser });
  assert.deepEqual(await f.sql('select connection_id from private.facebook_content_credentials'), []);
  await f.authorize();
  await f.messenger('deauthorize', { user_id: messengerUser });
  assert.deepEqual(await f.sql('select connection_id from private.facebook_content_credentials'), []);
  await assert.rejects(f.begin(), /Reconnect Messenger/);
  await f.connect();
  await f.authorize();
  const token = await f.messenger('credential', f.owner);
  await f.messenger('reauthorize', { ...f.owner, authorization_id: token.authorization_id });
  assert.deepEqual(await f.sql('select connection_id from private.facebook_content_credentials'), []);
  assert.deepEqual(await f.content('active', f.owner), []);
  await f.connect();
  await f.authorize();
  await f.sql("update private.facebook_content_credentials set expires_at=now()-interval '1 hour'");
  assert.deepEqual(await f.content('active', f.first), []);
  await assert.rejects(f.content('context', f.owner), /Reconnect Facebook content/);
  await f.authorize();
  await f.sql("update private.facebook_credentials set expires_at=now()-interval '1 hour'");
  assert.deepEqual(await f.content('active', f.first), []);
  await assert.rejects(f.content('context', f.owner), /Reconnect Messenger/);
  await f.connect();
  await f.authorize();
  await f.prepare();
  await f.messenger('disconnect', f.owner);
  assert.deepEqual(await f.sql('select connection_id from private.facebook_content_credentials'), []);
  assert.deepEqual(await f.sql('select connection_id from private.facebook_content_signup'), []);
  await f.connect();
  await f.authorize();
  await f.sql('delete from auth.users where id=$1', [f.owner.user]);
  assert.deepEqual(await f.sql('select connection_id from private.facebook_content_credentials'), []);
});

test('Write claims enforce roles, prevent replays across grants and only expose operation metadata', async t => {
  const f = await fixture(t);
  const ctx = await f.authorize();
  const photo = { ...ctx, request: randomUUID(), fingerprint: state(), kind: 'photo' };
  const reply = { ...ctx, user: f.member, request: randomUUID(), fingerprint: state(), kind: 'reply' };
  await assert.rejects(f.content('claim', { ...photo, user: f.member }), /write access/);
  await assert.rejects(f.content('claim', { ...reply, user: f.viewer }), /write access/);
  await assert.rejects(f.content('claim', { ...photo, fingerprint: 'bad' }), /Invalid/);
  const first = await f.content('claim', photo);
  assert.equal(first.claimed, true);
  assert.equal(first.operation.status, 'sending');
  assert.equal(first.operation.id, photo.request);
  assert.deepEqual(Object.keys(first.operation).sort(), ['id', 'kind', 'provider_id', 'status', 'updated_at']);
  assert.deepEqual(await f.content('claim', photo), { claimed: false, operation: first.operation });
  for (const changes of [{ kind: 'reply' }, { fingerprint: state() }]) {
    await assert.rejects(f.content('claim', { ...photo, ...changes }), { code: '23505' });
  }
  const newPage = await f.authorize(await f.connect(f.other, '9876512'));
  await assert.rejects(f.content('claim', { ...photo, ...newPage }), /already used/);
  await assert.rejects(f.content('finish', { ...photo, ...newPage, status: 'failed' }), /does not match/);
  const completed = await f.content('finish', { ...photo, status: 'completed', provider_id: '111_222' });
  assert.equal(completed.provider_id, '111_222');
  assert.deepEqual(await f.content('finish', { ...photo, status: 'failed' }), completed);
  assert.equal((await f.content('claim', reply)).claimed, true);
  await assert.rejects(f.content('finish', { ...reply, user: f.first.user, status: 'failed' }), /does not match/);
  await assert.rejects(f.content('finish', { ...reply, status: 'completed', provider_id: 'secret!' }), /constraint/);
  await assert.rejects(f.content('finish', { ...reply, status: 'sending' }), /Invalid/);
  const unknown = await f.content('finish', { ...reply, status: 'unknown' });
  assert.deepEqual(await f.content('claim', reply), { claimed: false, operation: unknown });
  assert.deepEqual(await f.content('operations', ctx), [unknown, completed]);
  assert.deepEqual(await f.content('operations', newPage), []);
  const late = { ...reply, request: randomUUID() };
  await f.content('claim', late);
  await f.content('disconnect', f.owner);
  assert.equal((await f.content('finish', { ...late, status: 'failed' })).status, 'failed');
  const renewed = await f.authorize();
  await assert.rejects(f.content('claim', { ...photo, ...renewed }), /already used/);
  await assert.rejects(f.content('claim', reply), /authorization changed/);
  await assert.rejects(f.content('operations', ctx), /authorization changed/);
  assert.equal((await f.content('operations', renewed)).length, 3);
});

test('Page write limits survive reconnect and permit safe reads of the original result', async t => {
  const f = await fixture(t);
  const ctx = await f.authorize();
  const claim = { ...ctx, request: randomUUID(), fingerprint: state(), kind: 'photo' };
  await f.content('claim', claim);
  for (let i = 1; i < 20; i++) await f.content('claim', { ...claim, request: randomUUID() });
  await assert.rejects(f.content('claim', { ...claim, request: randomUUID() }), /limit reached/);
  assert.equal((await f.content('claim', claim)).claimed, false);
  const renewed = await f.authorize();
  const photo = { ...claim, ...renewed, request: randomUUID() };
  await assert.rejects(f.content('claim', photo), /limit reached/);
  await f.sql("update private.facebook_content_operations set created_at=now()-interval '1 hour'");
  await f.sql(`insert into private.facebook_content_operations
    (id,workspace_id,connection_id,authorization_id,actor_id,kind,fingerprint,created_at)
    select gen_random_uuid(),$1,$2,$3,$4,'photo',$5,now()-interval '2 hours' from generate_series(1,30)`,
    [renewed.workspace, renewed.connection, renewed.authorization_id, renewed.user, state()]);
  await assert.rejects(f.content('claim', photo), /limit reached/);
  assert.equal((await f.content('claim', { ...photo, kind: 'reply' })).claimed, true);
  assert.equal((await f.content('operations', renewed)).length, 20);
});
