import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile,readdir} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';

const account='17841409993619501',parent='3298543490345785',config='1848538686298754';
const scope=['instagram_basic','instagram_manage_messages'];
const future=()=>new Date(Date.now()+86400000).toISOString();
const incoming=(overrides={})=>({account_id:account,from:'345678901234567',id:'mid.real',event:'message',kind:'text',body:'A genuine fixture message',timestamp:new Date().toISOString(),...overrides});

async function fixture(){
  const db=new PGlite();
  await db.exec(`create role anon;create role authenticated;create role service_role;create schema auth;
    create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz);
    create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
    grant usage on schema auth to authenticated;grant execute on function auth.uid() to authenticated;`);
  const directory=new URL('../supabase/migrations/',import.meta.url);
  for(const file of (await readdir(directory)).filter(file=>file.endsWith('.sql')).sort())await db.exec(await readFile(new URL(file,directory),'utf8'));
  const users={owner:randomUUID(),member:randomUUID(),viewer:randomUUID(),outsider:randomUUID()};
  for(const user of Object.values(users))await db.query('insert into auth.users(id) values($1)',[user]);
  async function role(user=null,name='service_role'){
    await db.exec('reset role');
    await db.query("select set_config('request.jwt.claim.sub',$1,false)",[user||'']);
    await db.query("select set_config('request.jwt.claims',$1,false)",[JSON.stringify({role:name,sub:user})]);
    await db.exec('set role '+name);
  }
  async function rpc(name,args){return (await db.query(`select public.${name}(${args.map((_,i)=>'$'+(i+1)).join(',')}) result`,args)).rows[0].result;}
  async function server(action,payload={},legacy=false){await role();return rpc(legacy?'instagram_server':'instagram_unified_server',[action,JSON.stringify(payload)]);}
  async function content(action,payload){await role();return rpc('instagram_content_server',[action,JSON.stringify(payload)]);}
  await role(users.owner,'authenticated');const workspace=(await db.query("select public.create_workspace('Pilot') id")).rows[0].id;
  await role(users.outsider,'authenticated');const other=(await db.query("select public.create_workspace('Other') id")).rows[0].id;
  await db.exec('reset role');
  for(const name of ['member','viewer'])await db.query('insert into public.workspace_members(workspace_id,user_id,role) values($1,$2,$3)',[workspace,users[name],name]);
  const child={workspace,user:users.owner,account_id:account,display_name:'fixture_receiver',provider_user_id:'888888888888888',authorization_id:randomUUID(),encrypted_token:'child-encrypted-token-must-remain-unchanged',expires_at:future()};
  const connection=await server('connect',child,true);
  const context={workspace,user:users.owner,connection:connection.id,authorization_id:child.authorization_id};
  await content('grant_scopes',{...context,scopes:['instagram_business_basic','instagram_business_manage_messages','instagram_business_manage_comments','instagram_business_content_publish','instagram_business_manage_insights']});
  await server('activate',context,true);
  const bind={workspace,user:users.owner,connection:connection.id,account_id:account,parent_app_id:parent,config_id:config,token_type:'SYSTEM_USER',asset_ids:[account],system_user_id:'123456789012345',client_business_id:'234567890123456',authorization_id:randomUUID(),expires_at:future(),scopes:scope,encrypted_token:'unified-encrypted-token-different-and-long-enough'};
  const identity={workspace,connection:connection.id};
  async function rows(sql,args=[]){await db.exec('reset role');return (await db.query(sql,args)).rows;}
  async function prepare(request=randomUUID(),body='A real reply',user=users.owner,thread){
    await role(user,'authenticated');
    if(!thread)thread=(await db.query('select id from public.conversations where workspace_id=$1',[workspace])).rows[0].id;
    return rpc('instagram_unified_prepare_send',[workspace,thread,request,body]);
  }
  return {db,users,workspace,other,child,connection,context,bind,identity,role,rpc,server,content,rows,prepare};
}

test('Username enrichment repairs existing placeholders on duplicate sync and preserves edited names and tenant routing',async()=>{
  const f=await fixture();try{
    await f.server('bind',f.bind);
    const peers=['345678901234567','345678901234568','345678901234569'];
    const events=peers.map((from,index)=>incoming({from,id:'profile-mid-'+index}));
    const inbound={parent_app_id:parent,authorization_id:f.bind.authorization_id,events};await f.server('inbound',inbound);assert.equal((await f.server('inbound',inbound)).imported,0);
    const contacts=await f.rows('select c.id,c.name,v.external_participant from public.contacts c join public.conversations v on v.contact_id=c.id order by v.external_participant');
    await f.rows('update public.contacts set name=$1 where id=$2',['Customer chosen name',contacts[1].id]);await f.rows('update public.contacts set name=$1 where id=$2',['@already_known',contacts[2].id]);
    const otherConnection=randomUUID(),otherContact=randomUUID();
    await f.rows("insert into public.channel_connections(id,workspace_id,channel,external_account_id,display_name,status) values($1,$2,'Instagram','17849999999999999','other','connected')",[otherConnection,f.other]);
    await f.rows('insert into public.contacts(id,workspace_id,name) values($1,$2,$3)',[otherContact,f.other,'Instagram user '+peers[0]]);
    await f.rows('insert into public.conversations(workspace_id,contact_id,connection_id,external_participant) values($1,$2,$3,$4)',[f.other,otherContact,otherConnection,peers[0]]);
    const before=await f.rows('select to_jsonb(v) value from public.conversations v order by id'),messages=await f.rows('select to_jsonb(m) value from public.messages m order by id');
    const payload={...f.identity,user:f.users.owner,account_id:account,parent_app_id:parent,authorization_id:f.bind.authorization_id,profiles:[...peers.map((id,index)=>({id,username:'customer_'+index})),{id:account,username:'own_account'},{id:'987654321012345',username:'unknown_peer'}]};
    assert.equal((await f.server('profiles',payload)).updated,1);
    assert.deepEqual((await f.rows('select name from public.contacts where id=any($1) order by name',[contacts.map(c=>c.id)])).map(c=>c.name),['@already_known','@customer_0','Customer chosen name']);
    assert.equal((await f.rows('select name from public.contacts where id=$1',[otherContact]))[0].name,'Instagram user '+peers[0]);
    assert.deepEqual(await f.rows('select to_jsonb(v) value from public.conversations v order by id'),before);assert.deepEqual(await f.rows('select to_jsonb(m) value from public.messages m order by id'),messages);
    assert.equal((await f.server('profiles',payload)).updated,0);
  }finally{await f.db.close();}
});

test('Username enrichment requires service and workspace write authority plus the current exact account authorization',async()=>{
  const f=await fixture();try{
    await f.server('bind',f.bind);await f.server('inbound',{parent_app_id:parent,events:[incoming()]});
    const payload={...f.identity,user:f.users.owner,account_id:account,parent_app_id:parent,authorization_id:f.bind.authorization_id,profiles:[{id:incoming().from,username:'valid_customer'}]};
    for(const role of ['anon','authenticated']){await f.role(f.users.owner,role);await assert.rejects(f.rpc('instagram_unified_server',['profiles',JSON.stringify(payload)]),/permission denied/);}
    await f.role();await assert.rejects(f.db.query("select private.instagram_unified_before_contact_usernames('health','{}')"),/permission denied/);
    for(const user of [f.users.viewer,f.users.outsider])await assert.rejects(f.server('profiles',{...payload,user}),/write access/);
    for(const fields of [{workspace:f.other,user:f.users.outsider},{account_id:'17840000000000000'},{parent_app_id:'999999'},{authorization_id:randomUUID()}])await assert.rejects(f.server('profiles',{...payload,...fields}),/does not match|authorization changed/);
    for(const profiles of [null,[{id:incoming().from,username:'invalid name'}],[...payload.profiles,...payload.profiles],Array.from({length:21},(_,i)=>({id:String(100000+i),username:'a'}))])await assert.rejects(f.server('profiles',{...payload,profiles}),/Invalid Instagram profiles/);
    await f.server('bind',{...f.bind,authorization_id:randomUUID()});await assert.rejects(f.server('profiles',payload),/authorization changed/);
    await f.role(f.users.owner,'authenticated');await f.rpc('instagram_disconnect',[f.workspace,f.connection.id]);await assert.rejects(f.server('profiles',payload),/authorization changed/);
    assert.equal((await f.rows('select name from public.contacts where workspace_id=$1',[f.workspace]))[0].name,'Instagram user '+incoming().from);
  }finally{await f.db.close();}
});

test('Unified pilot binding is owner-scoped, exact-asset, private and preserves content and WhatsApp',async()=>{
  const f=await fixture();const {db,users,workspace,other,bind,identity,context}=f;
  try{
    await f.role(null,'anon');await assert.rejects(f.rpc('instagram_unified_server',['health','{}']),/permission denied/);
    await f.role(users.owner,'authenticated');await assert.rejects(f.rpc('instagram_unified_server',['health','{}']),/permission denied/);
    await assert.rejects(db.query('select * from private.instagram_unified_credentials'),/permission denied/);
    await f.role();await assert.rejects(db.query('select * from private.instagram_unified_credentials'),/permission denied/);
    await assert.rejects(db.query("select private.instagram_legacy_server('health','{}')"),/permission denied/);
    await assert.rejects(f.server('bind',{...bind,user:users.member}),/owners/);
    await assert.rejects(f.server('bind',{...bind,workspace:other,user:users.outsider}),/connection not found/);
    for(const invalid of [{account_id:'17841400000000000'},{parent_app_id:'999999'},{config_id:'999999'},{token_type:'USER'},{asset_ids:[]},{asset_ids:[account,'999999']},{scopes:['instagram_basic']},{expires_at:new Date(Date.now()-1000).toISOString()},{expires_at:new Date(Date.now()+86400000*90).toISOString()}]){
      await assert.rejects(f.server('bind',{...bind,...invalid}),/authorization does not match/);
    }
    assert.equal(await f.server('credential',identity),null);
    await db.exec('reset role');
    const whatsapp=randomUUID();
    await db.query("insert into public.channel_connections(id,workspace_id,channel,external_account_id,display_name,status) values($1,$2,'WhatsApp','555555555555555','WhatsApp fixture','connected')",[whatsapp,workspace]);
    await db.query('insert into private.whatsapp_credentials(connection_id,encrypted_token,provider_user_id) values($1,$2,$3)',[whatsapp,'whatsapp-encrypted-token-must-remain-unchanged','777777']);
    const waBefore=await f.rows('select to_jsonb(c) connection,to_jsonb(k) credential from public.channel_connections c join private.whatsapp_credentials k on k.connection_id=c.id where c.id=$1',[whatsapp]);
    const before=await f.content('context',context);
    const bound=await f.server('bind',bind);assert.equal(bound.route,'unified');
    assert.deepEqual(await f.content('context',context),before);
    assert.deepEqual(await f.rows('select to_jsonb(c) connection,to_jsonb(k) credential from public.channel_connections c join private.whatsapp_credentials k on k.connection_id=c.id where c.id=$1',[whatsapp]),waBefore);
    assert.equal(await f.server('credential',identity,true),null);
    const credential=await f.server('credential',identity);assert.equal(credential.encrypted_token,bind.encrypted_token);assert.equal(credential.parent_app_id,parent);
    const routes=await f.server('routes',{workspace,user:users.viewer});assert.equal(routes.length,1);assert.equal(routes[0].connection_id,bind.connection);assert.equal(JSON.stringify(routes).includes('encrypted'),false);
    await assert.rejects(f.server('routes',{workspace,user:users.outsider}),/membership/);
    assert.equal((await f.server('routable',{account_ids:[account,'999999']})).length,1);
    await assert.rejects(f.server('bind',{...bind,authorization_id:randomUUID(),system_user_id:'999999999999999'}),/immutable/);
    await assert.rejects(f.server('bind',bind),/new authorization/);
  }finally{await db.close();}
});

test('Binding and child ingestion have safe serialized outcomes; stale Unified batches roll back atomically',async()=>{
  const f=await fixture();const {db,bind,identity}=f;
  try{
    // Child arrival first: no pilot may adopt a pre-existing recipient namespace.
    await f.server('inbound',{events:[incoming()]},true);
    await assert.rejects(f.server('bind',bind),/empty Instagram inbox/);
    assert.equal(await f.server('credential',identity),null);
    assert.equal((await f.rows('select * from public.messages')).length,1);
  }finally{await db.close();}
  const g=await fixture();
  try{
    // Binding first: a later child event is ignored, even if its IDs look identical.
    await g.server('bind',g.bind);
    await g.server('inbound',{events:[incoming()]},true);
    assert.equal((await g.rows('select * from public.conversations')).length,0);
    const renewal={...g.bind,authorization_id:randomUUID()};await g.server('bind',renewal);
    await assert.rejects(g.server('inbound',{parent_app_id:parent,authorization_id:g.bind.authorization_id,events:[incoming()]}),/authorization changed/);
    assert.equal((await g.rows('select * from public.messages')).length,0);
    await assert.rejects(g.server('inbound',{parent_app_id:parent,authorization_id:renewal.authorization_id,events:[incoming(),incoming({id:'bad',from:'not-an-id'})]}),/message identity/);
    assert.equal((await g.rows('select * from public.contacts')).length,0);
    assert.equal((await g.rows('select * from public.conversations')).length,0);
    assert.equal((await g.rows('select * from public.messages')).length,0);
    await g.server('inbound',{parent_app_id:parent,authorization_id:renewal.authorization_id,events:[incoming()]});
    assert.equal((await g.rows('select * from public.messages')).length,1);
    // Delayed old-token failure cannot disable the freshly bound authorization.
    assert.equal((await g.server('reauthorize',{...g.identity,authorization_id:g.bind.authorization_id})).updated,false);
    assert.equal((await g.server('credential',g.identity)).authorization_id,renewal.authorization_id);
  }finally{await g.db.close();}
});

test('Unified ingestion isolates parent and workspace, deduplicates, preserves time and applies route-specific deletion',async()=>{
  const f=await fixture();const {db,bind,workspace,other}=f;
  try{
    await f.server('bind',bind);
    await assert.rejects(f.server('inbound',{parent_app_id:'999999',events:[incoming()]}),/Invalid Unified events/);
    const first=incoming({workspace:other}),older=incoming({id:'mid.older',timestamp:new Date(Date.now()-3600000).toISOString()});
    assert.equal((await f.server('inbound',{parent_app_id:parent,events:[first,first,older,incoming({account_id:'999999',id:'unknown'})]})).imported,2);
    const [thread]=await f.rows('select * from public.conversations');assert.equal(thread.workspace_id,workspace);
    assert.equal(new Date(thread.last_inbound_at).getTime(),Date.parse(first.timestamp));
    const messages=await f.rows('select * from public.messages');assert.equal(messages.length,2);assert.ok(messages.every(m=>m.provider_message_id.startsWith(`instagram-unified:${parent}:${account}:`)));
    const [contact]=await f.rows('select marketing_whatsapp,marketing_email from public.contacts');assert.deepEqual(contact,{marketing_whatsapp:false,marketing_email:false});
    await f.role(f.users.outsider,'authenticated');assert.equal((await db.query('select * from public.messages')).rows.length,0);
    await f.server('inbound',{events:[incoming({event:'delete'})]},true);
    assert.equal((await f.rows("select kind from public.messages where provider_message_id like '%:mid.real'"))[0].kind,'text');
    await f.server('inbound',{parent_app_id:parent,events:[incoming({event:'delete'}),incoming({id:'removed-first',event:'delete'})]});
    await f.server('inbound',{parent_app_id:parent,events:[first,incoming({id:'removed-first'})]});
    assert.equal((await f.rows('select * from public.messages')).length,2);
    assert.equal((await f.rows("select kind from public.messages where provider_message_id like '%:mid.real'"))[0].kind,'deleted');
    await f.server('bind',{...bind,authorization_id:randomUUID()});
    assert.equal((await f.rows('select * from public.conversations')).length,1);
  }finally{await db.close();}
});

test('Unified replies enforce roles, 24 hours, credential generation, idempotency and no legacy fallback',async()=>{
  const f=await fixture();const {db,bind,identity,workspace,users}=f;
  try{
    await f.server('bind',bind);await f.server('inbound',{parent_app_id:parent,events:[incoming()]});
    const [thread]=await f.rows('select * from public.conversations');
    for(const user of [users.viewer,users.outsider])await assert.rejects(f.prepare(randomUUID(),'No',user,thread.id),/role cannot/);
    await f.role(users.owner,'authenticated');await assert.rejects(f.rpc('instagram_prepare_send',[workspace,thread.id,randomUUID(),'Wrong route']),/bound Unified/);
    const request=randomUUID(),prepared=await f.prepare(request,'Reply');
    assert.equal(prepared.created,true);assert.equal(prepared.recipient,thread.external_participant);assert.equal(prepared.account_id,account);assert.equal(prepared.parent_app_id,parent);assert.equal(prepared.authorization_id,bind.authorization_id);
    assert.equal((await f.prepare(request,'Reply')).created,false);
    await assert.rejects(f.prepare(request,'Changed'),/does not match/);
    const finish={workspace,request,parent_app_id:parent,authorization_id:bind.authorization_id,status:'accepted',provider_id:'mid.reply'};
    await assert.rejects(f.server('finish_send',finish,true),/bound Unified/);
    await assert.rejects(f.server('finish_send',{...finish,authorization_id:randomUUID()}),/authorization does not match/);
    // Rotation after a provider send does not discard its genuine accepted result.
    const renewal={...bind,authorization_id:randomUUID()};await f.server('bind',renewal);
    const sent=await f.server('finish_send',finish);assert.equal(sent.delivery_status,'accepted');assert.equal(sent.provider_message_id,`instagram-unified:${parent}:${account}:mid.reply`);
    assert.deepEqual(await f.server('finish_send',{...finish,status:'failed'}),sent);
    const unknown=randomUUID();await f.prepare(unknown,'Uncertain');await f.server('finish_send',{workspace,request:unknown,parent_app_id:parent,authorization_id:renewal.authorization_id,status:'unknown'});
    assert.equal((await f.prepare(unknown,'Uncertain')).created,false);
    await db.exec('reset role');await db.query("update public.conversations set last_inbound_at=now()-interval '25 hours' where id=$1",[thread.id]);
    await assert.rejects(f.prepare(),/must message you again/);
    await f.server('inbound',{parent_app_id:parent,events:[incoming({id:'new-window'})]});
    await db.exec('reset role');await db.query("update private.instagram_unified_credentials set expires_at=now()-interval '1 minute'");
    const expired=await f.server('credential',identity);assert.equal(expired.status,'reauthorize');assert.equal(expired.encrypted_token,null);
    assert.equal(await f.server('credential',identity,true),null);
    await assert.rejects(f.prepare(),/Reconnect Unified/);
    const before=(await f.rows('select * from public.messages')).length;
    await f.server('inbound',{parent_app_id:parent,events:[incoming({id:'expired'})]});assert.equal((await f.rows('select * from public.messages')).length,before);
    assert.ok((await f.content('context',f.context)).encrypted_token);
    assert.deepEqual(await f.server('routable',{account_ids:[account]}),[]);
  }finally{await db.close();}
});

test('Unified rate limits and lifecycle preserve child content but explicit disconnect disables both',async()=>{
  const f=await fixture();const {db,bind,identity,users,workspace,connection,child,context}=f;
  try{
    await f.server('bind',bind);await f.server('inbound',{parent_app_id:parent,events:[incoming()]});
    await assert.rejects(f.server('revoke',{parent_app_id:'999999',system_user_id:bind.system_user_id}),/revocation identity/);
    await f.server('revoke',{parent_app_id:parent,system_user_id:'999999999999999'});
    assert.equal((await f.server('credential',identity)).status,'connected');
    await f.server('revoke',{parent_app_id:parent,system_user_id:bind.system_user_id});
    assert.equal((await f.server('credential',identity)).status,'reauthorize');
    assert.equal(await f.server('credential',identity,true),null);
    assert.ok((await f.content('context',context)).encrypted_token);
    await f.server('bind',{...bind,authorization_id:randomUUID()});
    for(let n=0;n<30;n++)await f.prepare(randomUUID(),`Reply ${n}`);
    await assert.rejects(f.prepare(),/Message limit reached/);
    await f.server('reauthorize',{...identity,authorization_id:child.authorization_id},true);
    assert.equal((await f.server('credential',identity)).status,'connected');
    assert.equal((await f.rows('select status from public.channel_connections where id=$1',[connection.id]))[0].status,'connected');
    await assert.rejects(f.content('context',context),/Reconnect|not available|not ready/);
    const childRenewal={...child,authorization_id:randomUUID()};await f.server('connect',childRenewal,true);await f.server('activate',{...context,authorization_id:childRenewal.authorization_id},true);
    assert.equal((await f.server('credential',identity)).status,'connected');
    await f.server('revoke',{user_id:child.provider_user_id},true);assert.equal((await f.server('credential',identity)).status,'connected');
    await f.server('connect',{...child,authorization_id:randomUUID()},true);
    await f.role(users.viewer,'authenticated');await assert.rejects(f.rpc('instagram_disconnect',[workspace,connection.id]),/owners/);
    await f.role(users.owner,'authenticated');await f.rpc('instagram_disconnect',[workspace,connection.id]);
    const disconnected=await f.server('credential',identity);assert.equal(disconnected.status,'disconnected');assert.equal(disconnected.encrypted_token,null);
    await f.server('reauthorize',{...identity,authorization_id:disconnected.authorization_id});
    await f.server('revoke',{parent_app_id:parent,system_user_id:bind.system_user_id});
    assert.equal((await f.server('credential',identity)).status,'disconnected');
    assert.equal(await f.server('credential',identity,true),null);assert.equal((await f.rows('select * from private.instagram_credentials')).length,0);
    assert.equal((await f.rows('select * from private.instagram_unified_credentials')).length,1);
    const count=(await f.rows('select * from public.messages')).length;
    await f.server('inbound',{parent_app_id:parent,events:[incoming({id:'after-disconnect'})]});assert.equal((await f.rows('select * from public.messages')).length,count);
    // Reconnecting child content does not revive or replace the durable Unified route.
    const reconnect={...child,authorization_id:randomUUID()};await f.server('connect',reconnect,true);await f.server('activate',{...context,authorization_id:reconnect.authorization_id},true);
    assert.equal((await f.server('credential',identity)).status,'disconnected');assert.equal(await f.server('credential',identity,true),null);
    await f.server('bind',{...bind,authorization_id:randomUUID()});
    // Deletion still resolves the exact historical child link after its token was revoked.
    await f.server('revoke',{user_id:child.provider_user_id},true);
    await f.server('delete_request',{user_id:child.provider_user_id},true);
    assert.equal((await f.server('credential',identity)).status,'disconnected');assert.equal((await f.rows('select * from private.instagram_credentials')).length,0);
  }finally{await db.close();}
});

test('Child OAuth renewal saves permissions before activation while Unified messaging remains independent',async()=>{
  const f=await fixture();const {db,bind,child,context,identity,connection}=f;
  const scopes=['instagram_business_basic','instagram_business_manage_messages','instagram_business_manage_comments','instagram_business_content_publish','instagram_business_manage_insights'];
  try{
    await f.server('bind',bind);
    const renewal={...child,authorization_id:randomUUID(),encrypted_token:'renewed-child-token-encrypted-long-enough'};
    const renewedContext={...context,authorization_id:renewal.authorization_id};
    const connected=await f.server('connect',renewal,true);
    assert.equal(connected.status,'connecting');
    assert.equal((await f.rows('select status from public.channel_connections where id=$1',[connection.id]))[0].status,'connecting');
    assert.equal((await f.server('credential',identity)).status,'connected');
    assert.equal((await f.server('routable',{account_ids:[account]})).length,1);
    await assert.rejects(f.content('context',renewedContext),/Reconnect Instagram/);
    // This is the actual controller order: exchange -> connect -> grant -> subscribe -> activate.
    assert.equal((await f.content('grant_scopes',{...renewedContext,scopes})).saved,true);
    await f.server('inbound',{parent_app_id:parent,events:[incoming()]});
    assert.equal((await f.prepare()).route,'unified');
    assert.equal((await f.server('activate',renewedContext,true)).status,'connected');
    const content=await f.content('context',renewedContext);
    assert.equal(content.encrypted_token,renewal.encrypted_token);assert.deepEqual(content.scopes,scopes);
    assert.equal((await f.server('credential',identity)).authorization_id,bind.authorization_id);
    // A subscription failure after granting content scopes invokes child reauthorize.
    const failed={...child,authorization_id:randomUUID()};
    const failedContext={...context,authorization_id:failed.authorization_id};
    await f.server('connect',failed,true);
    await f.content('grant_scopes',{...failedContext,scopes});
    await f.server('reauthorize',failedContext,true);
    assert.equal((await f.rows('select status from public.channel_connections where id=$1',[connection.id]))[0].status,'connected');
    assert.equal((await f.server('credential',identity)).authorization_id,bind.authorization_id);
    assert.equal((await f.server('credential',identity)).status,'connected');
    await assert.rejects(f.content('context',failedContext),/Reconnect Instagram/);
    await f.server('inbound',{parent_app_id:parent,events:[incoming({id:'after-content-failure'})]});
    assert.equal((await f.rows("select * from public.messages where direction='inbound'")).length,2);
  }finally{await db.close();}
});
