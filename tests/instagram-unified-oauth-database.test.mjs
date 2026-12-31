import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {readFile,readdir} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';

const parent='3298543490345785',config='1848538686298754';
const accounts=[{id:'17841411111111111',username:'customer_one'},{id:'17841422222222222',username:'customer_two'}];
const scopes=['instagram_basic','instagram_manage_messages','public_profile'];
const nonce=()=>randomBytes(32).toString('hex');
const future=()=>new Date(Date.now()+86400000).toISOString();
async function fixture({skipCustomerMigration=false}={}){
  const db=new PGlite();
  await db.exec(`create role anon;create role authenticated;create role service_role;create schema auth;
    create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz);
    create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
    grant usage on schema auth to authenticated;grant execute on function auth.uid() to authenticated;`);
  const directory=new URL('../supabase/migrations/',import.meta.url);
  for(const file of (await readdir(directory)).filter(file=>file.endsWith('.sql')&&!(skipCustomerMigration&&file==='202611170002_unified_customer_oauth.sql')).sort())await db.exec(await readFile(new URL(file,directory),'utf8'));
  const users={owner:randomUUID(),member:randomUUID(),viewer:randomUUID(),outsider:randomUUID()};
  for(const user of Object.values(users))await db.query('insert into auth.users(id) values($1)',[user]);
  async function role(user=null,name='service_role'){
    await db.exec('reset role');
    await db.query("select set_config('request.jwt.claim.sub',$1,false)",[user||'']);
    await db.query("select set_config('request.jwt.claims',$1,false)",[JSON.stringify({role:name,sub:user})]);
    await db.exec('set role '+name);
  }
  async function rpc(name,args){return (await db.query(`select public.${name}(${args.map((_,i)=>'$'+(i+1)).join(',')}) result`,args)).rows[0].result;}
  async function rows(sql,args=[]){await db.exec('reset role');return (await db.query(sql,args)).rows;}
  async function service(action,payload={},name='instagram_unified_auth_server'){await role();return rpc(name,[action,JSON.stringify(payload)]);}
  await role(users.owner,'authenticated');const workspace=await rpc('create_workspace',['Customers']);
  await role(users.outsider,'authenticated');const other=await rpc('create_workspace',['Other']);
  for(const name of ['member','viewer'])await rows('insert into public.workspace_members(workspace_id,user_id,role) values($1,$2,$3)',[workspace,users[name],name]);
  const context={workspace,user:users.owner};
  async function begin(hash=nonce(),ctx=context){await role(ctx.user,'authenticated');await rpc('instagram_unified_begin_signup',[ctx.workspace,hash]);return hash;}
  async function consume(hash,ctx=context){await role(ctx.user,'authenticated');return rpc('instagram_unified_consume_signup',[ctx.workspace,hash]);}
  function grant(state_hash,overrides={},ctx=context){return {...ctx,state_hash,selection_id:randomUUID(),parent_app_id:parent,config_id:config,token_type:'SYSTEM_USER',system_user_id:'123456789012345',client_business_id:'234567890123456',expires_at:future(),scopes,accounts,encrypted_token:'encrypted-pending-grant-never-exposed-to-browser',...overrides};}
  async function stage(overrides={},ctx=context){const state=await begin(nonce(),ctx);await consume(state,ctx);const value=grant(state,overrides,ctx);const result=await service('prepare',value);return {...value,result};}
  async function bind(pending,account_id=accounts[0].id,extra={}){return service('bind',{workspace:pending.workspace,user:pending.user,selection:pending.selection_id,account_id,authorization_id:randomUUID(),encrypted_token:'permanent-encrypted-grant-for-selected-account',...extra});}
  async function disconnect(connection){await role(users.owner,'authenticated');return rpc('instagram_disconnect',[workspace,connection]);}
  async function child(account=accounts[0]){
    const cred={...context,account_id:account.id,display_name:account.username,provider_user_id:'88888888888888',authorization_id:randomUUID(),expires_at:future(),encrypted_token:'child-encrypted-grant-preserved-exactly'};
    const cc=await service('connect',cred,'instagram_server');
    await service('grant_scopes',{...context,connection:cc.id,authorization_id:cred.authorization_id,scopes:['instagram_business_basic','instagram_business_manage_comments']},'instagram_content_server');
    await service('activate',{...context,connection:cc.id,authorization_id:cred.authorization_id},'instagram_server');return {cc,cred};
  }
  return {db,users,workspace,other,context,role,rpc,rows,service,begin,consume,grant,stage,bind,disconnect,child};
}

test('Unified OAuth state is owner-only, single-use, workspace-bound and superseded by a new attempt',async()=>{
  const f=await fixture();try{
    for(const role of ['anon','authenticated']){await f.role(f.users.owner,role);await assert.rejects(f.rpc('instagram_unified_auth_server',['health','{}']),/permission denied/);}
    for(const role of ['anon','authenticated','service_role']){
      await f.role(f.users.owner,role);
      for(const table of ['instagram_unified_pending','instagram_unified_signup','instagram_unified_epochs','instagram_unified_privacy_requests'])await assert.rejects(f.db.query(`select * from private.${table}`),/permission denied/);
    }
    for(const user of [f.users.member,f.users.viewer,f.users.outsider])await assert.rejects(f.begin(nonce(),{workspace:f.workspace,user}),/owners/);
    await assert.rejects(f.begin('wrong'),/Invalid connection state/);
    const first=await f.begin();await assert.rejects(f.consume(first,{workspace:f.other,user:f.users.outsider}),/expired|already used/);
    const second=await f.begin();await assert.rejects(f.consume(first),/expired|already used/);
    assert.equal(await f.consume(second),true);await assert.rejects(f.consume(second),/already used/);
    const prepared=f.grant(second);await f.service('prepare',prepared);await assert.rejects(f.service('prepare',prepared),/already used/);
    const selected=await f.service('selection',{...f.context,selection:prepared.selection_id});assert.equal(selected.encrypted_token,prepared.encrypted_token);
    await assert.rejects(f.service('selection',{...f.context,user:f.users.member,selection:prepared.selection_id}),/owners/);
    assert.equal(await f.service('selection',{workspace:f.other,user:f.users.outsider,selection:prepared.selection_id}),null);
    await f.begin();assert.equal(await f.service('selection',{...f.context,selection:prepared.selection_id}),null);
    assert.equal((await f.rows('select count(*)::int n from private.instagram_unified_pending'))[0].n,0);
    await f.begin();await f.begin();await assert.rejects(f.begin(),/Please wait/);
  }finally{await f.db.close();}
});

test('Only verified grants with bounded expiry, expected app and minimal scopes can be staged',async()=>{
  const f=await fixture();try{
    const hash=await f.begin();const grant=f.grant(hash);
    await assert.rejects(f.service('prepare',grant),/expired|already used/);await f.consume(hash);
    const invalid=[{parent_app_id:'111111'},{config_id:'111111'},{token_type:'USER'},{system_user_id:'person-name'},{client_business_id:null},{encrypted_token:'short'},{expires_at:new Date(Date.now()-1000).toISOString()},{expires_at:new Date(Date.now()+62*86400000).toISOString()},{scopes:['instagram_basic']},{scopes:[...scopes,'business_management']},{accounts:[]},{accounts:[...accounts,accounts[0]]},{accounts:[{id:'native-wrong',username:'valid'}]},{accounts:[{id:accounts[0].id,username:'bad username'}]},{accounts:Array.from({length:101},(_,i)=>({id:String(100000+i),username:'a'}))}];
    for(const bad of invalid)await assert.rejects(f.service('prepare',{...grant,...bad}),/Invalid/);
    assert.equal((await f.rows('select count(*)::int n from private.instagram_unified_pending'))[0].n,0);
    const result=await f.service('prepare',grant);assert.equal(result.prepared,true);assert.ok(Date.parse(result.selection_expires_at)<=Date.now()+600000);
    assert.equal(JSON.stringify(result).includes('encrypted'),false);assert.equal((await f.rows('select count(*)::int n from public.channel_connections'))[0].n,0);
  }finally{await f.db.close();}
});

test('Selected account is from stored assets, bound once, isolated across workspaces and routed without a pilot allowlist',async()=>{
  const f=await fixture();try{
    const pending=await f.stage();await assert.rejects(f.bind(pending,'17841499999999999'),/not included/);
    assert.equal((await f.rows('select count(*)::int n from public.channel_connections'))[0].n,0);
    const authorization=randomUUID(),cc=await f.bind(pending,accounts[1].id,{authorization_id:authorization});
    assert.equal(cc.display_name,'customer_two');assert.equal(cc.external_account_id,accounts[1].id);assert.equal(cc.workspace_id,f.workspace);assert.equal(await f.bind(pending),null);
    assert.equal((await f.service('activate',{...f.context,connection:cc.id,authorization_id:authorization})).messagingStatus,'connected');
    const other=await f.stage({}, {workspace:f.other,user:f.users.outsider});await assert.rejects(f.bind(other,accounts[1].id),/another workspace/);
    const event={account_id:accounts[1].id,from:'987654321012345',id:'customer-unified-mid',event:'message',kind:'text',body:'Incoming after customer connection',timestamp:new Date().toISOString()};
    assert.equal((await f.service('inbound',{parent_app_id:parent,events:[event]},'instagram_unified_server')).imported,1);
    const [message]=await f.rows('select * from public.messages');assert.equal(message.workspace_id,f.workspace);assert.equal(message.provider_message_id,`instagram-unified:${parent}:${accounts[1].id}:customer-unified-mid`);
    await f.service('inbound',{events:[{...event,id:'legacy-must-not-import'}]},'instagram_server');assert.equal((await f.rows('select * from public.messages')).length,1);
  }finally{await f.db.close();}
});

test('Legacy content remains intact, incompatible conversation history is blocked, and child renewal stays connecting',async()=>{
  const f=await fixture();try{
    const {cc,cred}=await f.child();const before=await f.rows('select to_jsonb(k) value from private.instagram_credentials k where connection_id=$1',[cc.id]);
    const staged=await f.stage();const bound=await f.bind(staged);assert.equal(bound.id,cc.id);
    assert.deepEqual(await f.rows('select to_jsonb(k) value from private.instagram_credentials k where connection_id=$1',[cc.id]),before);
    assert.deepEqual(await f.service('content_connections',f.context),[{connection_id:cc.id,connected:true}]);
    const childRenewal={...cred,authorization_id:randomUUID()};await f.service('connect',childRenewal,'instagram_server');
    const renewal=await f.stage();assert.equal((await f.bind(renewal)).status,'connecting');assert.deepEqual(await f.service('content_connections',f.context),[{connection_id:cc.id,connected:false}]);
    await f.service('grant_scopes',{...f.context,connection:cc.id,authorization_id:childRenewal.authorization_id,scopes:['instagram_business_basic']},'instagram_content_server');
    await f.service('activate',{...f.context,connection:cc.id,authorization_id:childRenewal.authorization_id},'instagram_server');assert.equal((await f.service('content_connections',{...f.context,user:f.users.viewer}))[0].connected,true);
    await assert.rejects(f.service('content_connections',{...f.context,user:f.users.outsider}),/membership/);
    const second=await f.child(accounts[1]);
    await f.service('inbound',{events:[{account_id:accounts[1].id,from:'987654321012345',id:'legacy-mid',event:'message',kind:'text',body:'Legacy history',timestamp:new Date().toISOString()}]},'instagram_server');
    const next=await f.stage();await assert.rejects(f.bind(next,accounts[1].id),/different messaging connection/);assert.equal((await f.rows('select * from private.instagram_unified_credentials where connection_id=$1',[second.cc.id])).length,0);
  }finally{await f.db.close();}
});

test('Disconnect invalidates pending grants and in-flight state; stale activation never revives a connection',async()=>{
  const f=await fixture();try{
    const {cc}=await f.child();const pending=await f.stage();await f.disconnect(cc.id);assert.equal(await f.bind(pending),null);
    const hash=await f.begin();await f.consume(hash);await f.disconnect(cc.id);await assert.rejects(f.service('prepare',f.grant(hash)),/expired|already used/);
    const fresh=await f.stage();const auth=randomUUID();await f.bind(fresh,accounts[0].id,{authorization_id:auth});await f.disconnect(cc.id);
    await assert.rejects(f.service('activate',{...f.context,connection:cc.id,authorization_id:auth}),/authorization changed/);
    assert.equal((await f.service('credential',{workspace:f.workspace,connection:cc.id},'instagram_unified_server')).status,'disconnected');assert.equal((await f.rows('select * from private.instagram_credentials')).length,0);
    const retry=await f.stage();await f.rows("update public.workspace_members set role='member' where workspace_id=$1 and user_id=$2",[f.workspace,f.users.owner]);
    await assert.rejects(f.bind(retry),/owners/);await assert.rejects(f.consume(retry.state_hash),/owners/);
  }finally{await f.db.close();}
});

test('Customer reauthorization can change business system user while keeping the same messaging namespace and history',async()=>{
  const f=await fixture();try{
    const first=await f.stage(),oldAuth=randomUUID(),cc=await f.bind(first,accounts[0].id,{authorization_id:oldAuth});
    await f.service('inbound',{parent_app_id:parent,events:[{account_id:accounts[0].id,from:'987654321012345',id:'preserved-mid',event:'message',kind:'text',body:'Preserved',timestamp:new Date().toISOString()}]},'instagram_unified_server');
    const history=await f.rows('select to_jsonb(m) value from public.messages m');
    const second=await f.stage({system_user_id:'444444444444444',client_business_id:'555555555555555'}),newAuth=randomUUID();assert.equal((await f.bind(second,accounts[0].id,{authorization_id:newAuth})).id,cc.id);
    assert.deepEqual(await f.rows('select to_jsonb(m) value from public.messages m'),history);assert.equal((await f.service('reauthorize',{workspace:f.workspace,connection:cc.id,authorization_id:oldAuth},'instagram_unified_server')).updated,false);
    await assert.rejects(f.service('activate',{...f.context,connection:cc.id,authorization_id:oldAuth}),/authorization changed/);assert.equal((await f.service('activate',{...f.context,connection:cc.id,authorization_id:newAuth})).messagingStatus,'connected');
    const [binding]=await f.rows('select * from private.instagram_unified_credentials');assert.equal(binding.system_user_id,'444444444444444');assert.equal(binding.client_business_id,'555555555555555');
  }finally{await f.db.close();}
});

test('Expired encrypted selections are actually deleted; readiness probes stay read-only and explicit begin cleans up',async()=>{
  const f=await fixture();try{
    const staged=await f.stage();await f.rows("update private.instagram_unified_pending set selection_expires_at=now()-interval '1 second' where selection_id=$1",[staged.selection_id]);
    assert.equal(await f.service('selection',{...f.context,selection:staged.selection_id}),null);assert.equal((await f.rows('select * from private.instagram_unified_pending')).length,0);await assert.rejects(f.service('prepare',staged),/already used/);
    const second=await f.stage();await f.rows("update private.instagram_unified_pending set expires_at=now()-interval '1 second' where selection_id=$1",[second.selection_id]);assert.equal((await f.service('health')).ready,true);assert.equal((await f.rows('select * from private.instagram_unified_pending')).length,1);await f.begin();assert.equal((await f.rows('select * from private.instagram_unified_pending')).length,0);
  }finally{await f.db.close();}
});

test('Signed parent-person privacy callbacks deduplicate, never infer asset identity and keep unfinished deletion pending',async()=>{
  const f=await fixture();try{
    const staged=await f.stage(),cc=await f.bind(staged),person=staged.system_user_id;const before=await f.rows('select to_jsonb(k) value from private.instagram_unified_credentials k');
    const payload={parent_app_id:parent,person_id:person,kind:'deauthorize'},privacy=await f.service('privacy_request',payload);assert.equal(privacy.status,'pending');assert.deepEqual(await f.service('privacy_request',payload),privacy);
    assert.deepEqual(await f.rows('select to_jsonb(k) value from private.instagram_unified_credentials k'),before);assert.equal((await f.service('credential',{workspace:f.workspace,connection:cc.id},'instagram_unified_server')).status,'connected');
    for(const role of ['anon','authenticated','service_role']){await f.role(f.users.owner,role);await assert.rejects(f.db.query('select private.complete_instagram_unified_privacy_request($1,$2,$3,$4)',[privacy.id,'operator','revoked','Verified owner and actual revocation completed.']),/permission denied/);}
    await assert.rejects(f.rows("update private.instagram_unified_privacy_requests set status='completed',completed_at=now(),resolution='revoked' where id=$1",[privacy.id]),/check constraint/);
    await f.rows('select private.complete_instagram_unified_privacy_request($1,$2,$3,$4)',[privacy.id,'verified operator','no_matching_data','Verified identity and checked relevant accounts; no matching customer data.']);assert.equal((await f.service('privacy_status',{id:privacy.id})).status,'completed');
    const wa=await f.service('delete_request',{user_id:person},'whatsapp_server');await assert.rejects(f.service('privacy_request',{parent_app_id:parent,person_id:'999999',kind:'delete',whatsapp_request_id:wa.id}),/does not match/);
    const deletion={parent_app_id:parent,person_id:person,kind:'delete',whatsapp_request_id:wa.id},request=await f.service('privacy_request',deletion);
    const duplicateWa=await f.service('delete_request',{user_id:person},'whatsapp_server');assert.equal((await f.service('privacy_request',{...deletion,whatsapp_request_id:duplicateWa.id})).id,request.id);
    assert.equal((await f.rows("select * from private.instagram_unified_privacy_requests where kind='delete'")).length,1);
    await f.rows('select private.complete_instagram_unified_privacy_request($1,$2,$3,$4)',[request.id,'verified operator','no_matching_data','Verified identity and checked relevant accounts; no matching customer data.']);assert.equal((await f.service('privacy_status',{id:request.id})).status,'pending');
    await f.rows("update private.whatsapp_deletions set status='completed' where id=$1",[duplicateWa.id]);const status=await f.service('privacy_status',{id:request.id});assert.equal(status.status,'completed');assert.equal(JSON.stringify(status).includes(person),false);
    await assert.rejects(f.service('privacy_request',{parent_app_id:'999999',person_id:person,kind:'delete'}),/Invalid/);
  }finally{await f.db.close();}
});
