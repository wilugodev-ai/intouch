import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

const pages = [{ id: '1234567', name: 'First Page' }, { id: '2345678', name: 'Second Page' }];
const person = '39876545';
const sealedToken = () => [12, 16, 64].map(length => randomBytes(length).toString('base64url')).join('.');
const userCipher = sealedToken();
const pageCipher = sealedToken();
const incoming = (overrides = {}) => ({
  event: 'message', id: 'mid.123', from: '3456789', page_id: pages[0].id,
  timestamp: new Date().toISOString(), kind: 'text', body: 'Hello', ...overrides,
});

async function fixture(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create schema auth;
    create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz);
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid
    $$;
    grant usage on schema auth to authenticated;
    grant execute on function auth.uid() to authenticated;
  `);
  const directory = new URL('../supabase/migrations/', import.meta.url);
  for (const file of (await readdir(directory)).filter(file => file.endsWith('.sql')).sort()) {
    await db.exec(await readFile(new URL(file, directory), 'utf8'));
  }
  async function role(name, user = '') {
    await db.exec('reset role');
    await db.query("select set_config('request.jwt.claim.sub',$1,false)", [user]);
    await db.query("select set_config('request.jwt.claims',$1,false)", [JSON.stringify({ role: name, sub: user })]);
    await db.exec('set role ' + name);
  }
  async function rows(sql, args = []) {
    await db.exec('reset role');
    return (await db.query(sql, args)).rows;
  }
  async function owner() {
    const user = randomUUID();
    await rows('insert into auth.users(id) values($1)', [user]);
    await role('authenticated', user);
    const [{ workspace }] = (await db.query("select public.create_workspace('Business') workspace")).rows;
    return { workspace, user };
  }
  const first = await owner();
  const other = await owner();
  const member = randomUUID();
  const viewer = randomUUID();
  for (const [user, access] of [[member, 'member'], [viewer, 'viewer']]) {
    await rows('insert into auth.users(id) values($1)', [user]);
    await rows('insert into public.workspace_members(workspace_id,user_id,role) values($1,$2,$3)',
      [first.workspace, user, access]);
  }
  async function server(action, payload = {}) {
    await role('service_role');
    const result = await db.query('select public.facebook_server($1,$2::jsonb) result', [action, JSON.stringify(payload)]);
    return result.rows[0].result;
  }
  async function names(action, payload) {
    await role('service_role');
    const result = await db.query('select public.facebook_contact_names($1,$2::jsonb) result', [action, JSON.stringify(payload)]);
    return result.rows[0].result;
  }
  const claimNames = (threads, ctx = first) => names('claim', { ...ctx, threads });
  const applyNames = (profiles, ctx = first) => names('apply', { ...ctx, profiles });
  async function begin(ctx = first) {
    const state = { ...ctx, state_hash: randomBytes(32).toString('hex') };
    assert.equal(await server('begin', state), true);
    return state;
  }
  function grant(state, fields = {}) {
    return { ...state, selection_id: randomUUID(), provider_user_id: person, pages,
      encrypted_token: userCipher, expires_at: null, ...fields };
  }
  async function stage(ctx = first, fields = {}) {
    const state = await begin(ctx);
    await server('consume', state);
    const result = await server('prepare', grant(state, fields));
    assert.equal(result.prepared, true);
    assert.ok(Date.parse(result.selection_expires_at) <= Date.now() + 600000);
    assert.ok(!JSON.stringify(result).includes(userCipher));
    return { ...ctx, selection: result.selection_id };
  }
  function binding(selection, page_id = pages[0].id) {
    return { ...selection, page_id, authorization_id: randomUUID(), encrypted_token: pageCipher, expires_at: null };
  }
  async function connect(page = pages[0], ctx = first, fields = {}) {
    const request = binding(await stage(ctx, fields), page.id);
    const channel = await server('bind', request);
    const active = { ...ctx, authorization_id: request.authorization_id, connection: channel.id };
    assert.equal((await server('activate', active)).status, 'connected');
    return active;
  }
  return { db, role, rows, first, other, member, viewer, server, begin, grant, stage, binding, connect,
    names, claimNames, applyNames };
}

test('Messenger RPC and encrypted grants are private. Signup is bound to one owner and one selected Page', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.server('health'), { ready: true });
  for (const role of ['anon', 'authenticated', 'service_role']) {
    await f.role(role, f.first.user);
    if (role !== 'service_role') {
      await assert.rejects(f.db.query("select public.facebook_server('health')"), /permission denied/);
    }
    await assert.rejects(f.db.query("select private.facebook_inbound('[]')"), /permission denied/);
    for (const table of ['facebook_signup', 'facebook_credentials', 'facebook_revocations']) {
      await assert.rejects(f.db.query('select * from private.' + table), /permission denied/);
    }
  }
  await f.role('service_role');
  await f.db.query("select set_config('request.jwt.claims','{}',false)");
  await assert.rejects(f.db.query("select public.facebook_server('health')"), /Server authorization required/);
  for (const user of [f.member, f.viewer, f.other.user]) {
    await assert.rejects(f.begin({ ...f.first, user }), /owners/);
  }
  const old = await f.begin();
  const state = await f.begin();
  await assert.rejects(f.server('consume', old), /already used/);
  await assert.rejects(f.server('consume', { ...state, ...f.other }), /already used/);
  await assert.rejects(f.server('prepare', f.grant(state)), /already used/);
  await f.server('consume', state);
  await assert.rejects(f.server('consume', state), /already used/);
  for (const invalid of [{ pages: [] }, { pages: [pages[0], pages[0]] }, { pages: [{ id: pages[0].id, name: {} }] },
    { encrypted_token: null }, { expires_at: new Date(Date.now() - 1000).toISOString() }]) {
    await assert.rejects(f.server('prepare', f.grant(state, invalid)), /Invalid/);
  }
  await assert.rejects(f.server('prepare', f.grant(state, { encrypted_token: 'plaintext'.repeat(10) })), /check constraint/);
  const grant = f.grant(state, { pages: [{ ...pages[0], access_token: 'ignored' }] });
  await f.server('prepare', grant);
  await assert.rejects(f.server('prepare', grant), /already used/);
  const selection = { ...f.first, selection: grant.selection_id };
  assert.equal(await f.server('selection', { ...selection, ...f.other }), null);
  const pending = await f.server('selection', selection);
  assert.equal(pending.provider_user_id, person);
  assert.deepEqual(pending.pages, [pages[0]]);
  assert.equal(pending.encrypted_token, userCipher);
  await assert.rejects(f.server('bind', f.binding(selection, pages[1].id)), /not included/);
  const request = f.binding(selection);
  await assert.rejects(f.server('bind', { ...request, encrypted_token: 'plaintext'.repeat(10) }), /check constraint/);
  assert.equal((await f.rows('select id from public.channel_connections')).length, 0);
  const cc = await f.server('bind', request);
  assert.equal(cc.channel, 'Facebook');
  assert.equal(cc.status, 'connecting');
  assert.equal(cc.display_name, pages[0].name);
  assert.ok(!JSON.stringify(cc).includes('encrypted'));
  assert.equal(await f.server('bind', request), null);
  const active = { ...f.first, connection: cc.id, authorization_id: request.authorization_id };
  assert.equal(await f.server('credential', active), null);
  assert.deepEqual(await f.server('active', f.first), []);
  await assert.rejects(f.server('activate', { ...active, authorization_id: randomUUID() }), /changed/);
  assert.equal((await f.server('activate', active)).status, 'connected');
  for (const user of [f.first.user, f.member, f.viewer]) {
    assert.deepEqual(await f.server('active', { ...f.first, user }), [cc.id]);
  }
  assert.deepEqual(await f.server('active', f.other), []);
  await assert.rejects(f.server('active', { ...f.first, user: f.other.user }), /membership/);
  assert.equal((await f.server('credential', active)).encrypted_token, pageCipher);
  assert.equal(await f.server('credential', { ...active, ...f.other }), null);
  const competing = f.binding(await f.stage(f.other));
  await assert.rejects(f.server('bind', competing), /another workspace/);
  assert.equal((await f.server('credential', active)).authorization_id, active.authorization_id);
  await assert.rejects(f.server('disconnect', { ...active, user: f.member }), /owners/);
  await f.server('disconnect', active);
  assert.deepEqual(await f.server('active', f.first), []);
  await assert.rejects(f.server('bind', competing), /another workspace/);
  assert.equal((await f.rows('select * from private.facebook_credentials')).length, 0);
});

test('Messenger routes by Page, deduplicates before contact creation and honors workspace isolation', async t => {
  const f = await fixture(t);
  const active = await f.connect();
  await f.connect(pages[1]);
  const message = incoming();
  await f.rows('insert into public.contacts(workspace_id,name) values($1,$2)',
    [f.first.workspace, 'Facebook user ' + message.from]);
  const events = [message, message, { ...message, page_id: pages[1].id }, { ...message, page_id: '9999999' }];
  assert.equal((await f.server('inbound', { events })).imported, 2);
  assert.equal((await f.server('inbound', { events })).imported, 0);
  const conversations = await f.rows('select * from public.conversations');
  assert.equal(conversations.length, 2);
  assert.notEqual(conversations[0].contact_id, conversations[1].contact_id);
  assert.equal((await f.rows('select id from public.contacts')).length, 3);
  const older = incoming({ id: 'old', timestamp: new Date(Date.now() - 90000000).toISOString() });
  assert.equal((await f.server('inbound', { events: [older] })).imported, 1);
  const [thread] = await f.rows('select * from public.conversations where connection_id=$1', [active.connection]);
  assert.equal(thread.last_inbound_at.toISOString(), message.timestamp);
  const invalid = incoming({ id: 'invalid', timestamp: new Date(Date.now() + 600000).toISOString() });
  await assert.rejects(f.server('inbound', { events: [incoming({ id: 'rollback' }), invalid] }), /timestamp/);
  await f.role('authenticated', f.viewer);
  assert.equal((await f.db.query('select * from public.messages')).rows.length, 3);
  await assert.rejects(f.db.query("update public.messages set body='foo'"), /permission denied/);
  await f.role('authenticated', f.other.user);
  for (const table of ['channel_connections', 'conversations', 'messages', 'contacts']) {
    assert.equal((await f.db.query('select * from public.' + table)).rows.length, 0);
  }
  await f.server('disconnect', active);
  assert.equal((await f.server('inbound', { events: [incoming({ id: 'late' })] })).imported, 0);
  assert.equal((await f.rows('select * from public.messages')).length, 3);
});

test('Messenger claims replies once, keeps the final result, checks membership and enforces the reply window', async t => {
  const f = await fixture(t);
  const active = await f.connect();
  const message = incoming();
  await f.server('inbound', { events: [message] });
  const [thread] = await f.rows('select * from public.conversations');
  const request = { ...f.first, user: f.member, thread: thread.id, request_id: randomUUID(), body: 'Thanks!' };
  for (const user of [f.viewer, f.other.user]) {
    await assert.rejects(f.server('prepare_send', { ...request, user }), /write access/);
  }
  await assert.rejects(f.server('prepare_send', { ...request, ...f.other }), /not found/);
  await assert.rejects(f.server('prepare_send', { ...request, body: 'x'.repeat(2001) }), /Invalid/);
  const claim = await f.server('prepare_send', request);
  assert.equal(claim.created, true);
  assert.equal(claim.recipient, message.from);
  assert.equal(claim.connection_id, active.connection);
  assert.equal(claim.authorization_id, active.authorization_id);
  assert.equal(claim.page_id, pages[0].id);
  assert.equal(claim.message.delivery_status, 'sending');
  assert.equal((await f.server('prepare_send', request)).created, false);
  await assert.rejects(f.server('prepare_send', { ...request, body: 'changed' }), /does not match/);
  await assert.rejects(f.server('prepare_send', { ...request, user: f.first.user }), /does not match/);
  const finish = { workspace: f.first.workspace, message: claim.message.id, status: 'accepted' };
  await assert.rejects(f.server('sent', finish), /Invalid/);
  await assert.rejects(f.server('sent', { ...finish, workspace: f.other.workspace }), /not found/);
  const sent = await f.server('sent', { ...finish, provider_id: 'mid.reply' });
  assert.equal(sent.delivery_status, 'accepted');
  assert.equal(sent.provider_message_id, 'facebook:' + message.page_id + ':mid.reply');
  assert.deepEqual(await f.server('sent', { ...finish, status: 'failed' }), sent);
  assert.deepEqual(await f.server('prepare_send', request), { created: false, message: sent });
  const next = { ...request, request_id: randomUUID() };
  await f.rows("update public.conversations set last_inbound_at=now()-interval '24 hours'");
  await assert.rejects(f.server('prepare_send', next), /24-hour/);
  await f.server('inbound', { events: [incoming({ id: 'reopen' })] });
  const fresh = await f.server('prepare_send', next);
  const uncertain = await f.server('sent', { ...finish, message: fresh.message.id, status: 'unknown' });
  assert.deepEqual(await f.server('prepare_send', next), { created: false, message: uncertain });
  await f.rows("update private.facebook_credentials set expires_at=now()-interval '1 minute'");
  assert.equal(await f.server('credential', active), null);
  assert.deepEqual(await f.server('active', f.first), []);
  await assert.rejects(f.server('prepare_send', { ...request, request_id: randomUUID() }), /Reconnect/);
  assert.equal((await f.server('inbound', { events: [incoming({ id: 'expired' })] })).imported, 0);
});

test('Messenger disconnect, failed subscription and Meta deauthorization fence stale attempts and clear grants', async t => {
  const f = await fixture(t);
  const old = await f.connect();
  const staged = await f.stage();
  await f.server('disconnect', old);
  assert.equal(await f.server('selection', staged), null);
  assert.equal(await f.server('bind', f.binding(staged)), null);
  await assert.rejects(f.server('activate', old), /authorization changed/);
  const stale = await f.begin();
  await f.server('consume', stale);
  await f.server('disconnect', old);
  await assert.rejects(f.server('prepare', f.grant(stale)), /already used/);
  const expired = await f.stage();
  await f.rows("update private.facebook_signup set created_at=now()-interval '11 minutes'");
  assert.equal(await f.server('selection', expired), null);
  assert.equal((await f.rows('select * from private.facebook_signup')).length, 0);
  const pending = f.binding(await f.stage());
  const failed = await f.server('bind', pending);
  assert.equal(failed.id, old.connection);
  const failedAuthorization = { ...old, authorization_id: pending.authorization_id };
  assert.deepEqual(await f.server('reauthorize', failedAuthorization), { updated: true });
  await assert.rejects(f.server('activate', failedAuthorization), /changed/);
  const renewed = await f.connect();
  assert.deepEqual(await f.server('reauthorize', old), { updated: false });
  assert.equal((await f.server('credential', renewed)).authorization_id, renewed.authorization_id);
  const unaffected = await f.connect(pages[1], f.other, { provider_user_id: '7654321' });
  const selection = await f.stage();
  const inflight = await f.begin(f.other);
  await f.server('consume', inflight);
  assert.deepEqual(await f.server('deauthorize', { user_id: person }), { revoked: true });
  assert.equal(await f.server('credential', renewed), null);
  assert.equal(await f.server('selection', selection), null);
  await assert.rejects(f.server('prepare', f.grant(inflight)), /already used/);
  assert.equal((await f.server('credential', unaffected)).authorization_id, unaffected.authorization_id);
  const restored = await f.connect();
  const losingAccess = await f.stage();
  await f.rows("update public.workspace_members set role='member' where workspace_id=$1 and user_id=$2",
    [f.first.workspace, f.first.user]);
  await assert.rejects(f.server('bind', f.binding(losingAccess)), /owners/);
  await assert.rejects(f.server('disconnect', restored), /owners/);
});

test('Messenger name lookups use only the latest inbound MID and preserve Page isolation and manual edits', async t => {
  const f = await fixture(t);
  const first = await f.connect();
  const second = await f.connect(pages[1]);
  const message = incoming({ id: 'mid:actual:123', timestamp: new Date(Date.now() - 60000).toISOString() });
  const placeholder = 'Facebook user ' + message.from;
  await f.server('inbound', { events: [message, { ...message, page_id: pages[1].id },
    incoming({ id: 'late-delivery', timestamp: new Date(Date.now() - 120000).toISOString() })] });
  const [a] = await f.rows('select * from public.conversations where connection_id=$1', [first.connection]);
  const [b] = await f.rows('select * from public.conversations where connection_id=$1', [second.connection]);
  await f.server('prepare_send', { ...f.first, thread: a.id, request_id: randomUUID(), body: 'Thanks!' });
  const [unrelated] = await f.rows('insert into public.contacts(workspace_id,name) values($1,$2) returning id',
    [f.first.workspace, placeholder]);
  const member = { ...f.first, user: f.member };
  const rows = await f.claimNames([a.id, b.id, randomUUID()], member);
  assert.equal(rows.length, 2);
  const profile = (thread, name) => {
    const { encrypted_token, ...identity } = rows.find(row => row.thread === thread.id);
    assert.equal(encrypted_token, pageCipher);
    return { ...identity, name };
  };
  const one = profile(a, '  Renée 王  ');
  const two = profile(b, 'Second customer');
  assert.deepEqual(one, { thread: a.id, connection: first.connection, authorization_id: first.authorization_id,
    page_id: pages[0].id, participant: message.from, message_id: message.id, name: '  Renée 王  ' });
  assert.equal(two.page_id, pages[1].id);
  assert.equal(two.connection, second.connection);
  assert.deepEqual(await f.claimNames([a.id, b.id]), []);
  assert.deepEqual(await f.applyNames([one]), { updated: 0 }); // Different actor.
  for (const change of [{ thread: b.id }, { connection: second.connection }, { authorization_id: second.authorization_id },
    { page_id: pages[1].id }, { participant: '9999999' }, { message_id: 'late-delivery' }]) {
    assert.deepEqual(await f.applyNames([{ ...one, ...change }], member), { updated: 0 });
  }
  await f.rows('update public.contacts set name=$1 where id=$2', ['Name from CRM', b.contact_id]);
  assert.deepEqual(await f.applyNames([one, two], member), { updated: 1 });
  assert.deepEqual(await f.applyNames([one, two], member), { updated: 0 });
  const names = new Map((await f.rows('select id,name from public.contacts')).map(c => [c.id, c.name]));
  assert.equal(names.get(a.contact_id), 'Renée 王');
  assert.equal(names.get(b.contact_id), 'Name from CRM');
  assert.equal(names.get(unrelated.id), placeholder);
  assert.deepEqual(await f.claimNames([a.id, b.id], member), []);
  await f.server('inbound', { events: [incoming({ id: 'next' })] });
  const [updated] = await f.rows('select * from public.conversations where id=$1', [a.id]);
  assert.equal(updated.external_participant, message.from);
  assert.equal(updated.contact_id, a.contact_id);
  assert.deepEqual(await f.claimNames([a.id]), []);
});

test('Messenger profile cooldown resets on new messages and grants, and stale results cannot update a contact', async t => {
  const f = await fixture(t);
  const old = await f.connect();
  await f.server('inbound', { events: [incoming({ timestamp: new Date(Date.now() - 120000).toISOString() })] });
  const [thread] = await f.rows('select * from public.conversations');
  const claim = () => f.claimNames([thread.id]);
  const apply = row => f.applyNames([{ ...row, name: 'Retrieved name' }]);
  assert.deepEqual(await apply({ thread: thread.id, connection: old.connection, authorization_id: old.authorization_id,
    participant: incoming().from, page_id: pages[0].id, message_id: incoming().id }), { updated: 0 });
  const [first] = await claim();
  assert.deepEqual(await claim(), []);
  await f.rows("update private.facebook_contact_attempts set claimed_at=now()-interval '2 hours'");
  assert.deepEqual(await apply(first), { updated: 0 });
  assert.deepEqual(await claim(), [first]);
  await f.server('inbound', { events: [incoming({ id: 'new-mid' })] });
  assert.deepEqual(await apply(first), { updated: 0 });
  const [newMessage] = await claim();
  assert.equal(newMessage.message_id, 'new-mid');
  const rotated = await f.connect();
  assert.deepEqual(await apply(newMessage), { updated: 0 });
  const [newGrant] = await claim();
  assert.equal(newGrant.authorization_id, rotated.authorization_id);
  await f.rows("update private.facebook_credentials set expires_at=now()-interval '1 minute'");
  assert.deepEqual(await apply(newGrant), { updated: 0 });
  assert.deepEqual(await claim(), []);
  await f.server('disconnect', rotated);
  assert.deepEqual(await f.rows('select * from private.facebook_contact_attempts'), []);
  assert.deepEqual(await claim(), []);
  await f.connect();
  const [last] = await claim();
  await f.server('deauthorize', { user_id: person });
  assert.deepEqual(await apply(last), { updated: 0 });
  assert.deepEqual(await claim(), []);
  assert.deepEqual(await f.rows('select * from private.facebook_contact_attempts'), []);
  assert.equal((await f.rows('select name from public.contacts'))[0].name, 'Facebook user ' + incoming().from);
});

test('Messenger names reject unauthorized actors, malformed batches, cross-workspace claims and wrong Page MIDs', async t => {
  const f = await fixture(t);
  await f.connect();
  await f.server('inbound', { events: [incoming()] });
  const [{ id }] = await f.rows('select id from public.conversations');
  for (const role of ['anon', 'authenticated', 'service_role']) {
    await f.role(role, f.first.user);
    if (role !== 'service_role') {
      await assert.rejects(f.db.query("select public.facebook_contact_names('claim','{}')"), /permission denied/);
    }
    await assert.rejects(f.db.query('select * from private.facebook_contact_attempts'), /permission denied/);
  }
  await f.db.query("select set_config('request.jwt.claims','{}',false)");
  await assert.rejects(f.db.query("select public.facebook_contact_names('claim','{}')"), /Server authorization required/);
  for (const user of [f.viewer, f.other.user]) {
    await assert.rejects(f.claimNames([id], { ...f.first, user }), /write access/);
    await assert.rejects(f.applyNames([], { ...f.first, user }), /write access/);
  }
  assert.deepEqual(await f.claimNames([id], f.other), []);
  await assert.rejects(f.names('other', f.first), /Invalid/);
  for (const bad of [null, {}, [null], ['bad'], [id, id.toUpperCase()], Array.from({ length: 26 }, () => randomUUID())]) {
    await assert.rejects(f.claimNames(bad), /Invalid|Duplicate/);
  }
  assert.deepEqual(await f.claimNames([]), []);
  const [row] = await f.claimNames([id]);
  const profile = { ...row, name: 'Valid' };
  delete profile.encrypted_token;
  assert.deepEqual(await f.applyNames([profile], f.other), { updated: 0 });
  for (const bad of [null, {}, [null], [{}], [profile, profile], Array(26).fill(profile),
    ...['', '   ', 'a'.repeat(301), 'line\nbreak', {}, 22, 'Facebook user ' + row.participant].map(name => [{ ...profile, name }]),
    ...['participant', 'thread', 'connection', 'page_id', 'message_id', 'authorization_id'].map(key => [{ ...profile, [key]: 123456 }])]) {
    await assert.rejects(f.applyNames(bad), /Invalid|Duplicate/);
  }
  await f.rows("update public.workspace_members set role='viewer' where user_id=$1", [f.first.user]);
  await assert.rejects(f.applyNames([profile]), /write access/);
  await f.rows("update public.messages set provider_message_id='facebook:2345678:mid.123'");
  await f.rows("update private.facebook_contact_attempts set claimed_at=now()-interval '2 hours'");
  assert.deepEqual(await f.claimNames([id], { ...f.first, user: f.member }), []);
});
