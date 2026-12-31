import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {randomBytes,randomUUID} from 'node:crypto';
import {readFile,readdir} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';
const require=createRequire(new URL('../apps/api/package.json',import.meta.url));
const {instagramEvents,instagramWebhookStats,instagramWebhookAccountIds,InstagramEventError,sealInstagramToken,openInstagramToken}=require('./dist/instagram-rules');
const {openToken}=require('./dist/whatsapp-rules');
const {InstagramProvider}=require('./dist/instagram-provider');
const {InstagramStore}=require('./dist/instagram-store');

test('Instagram messages validate the account, ignore echoes, preserve deletes and isolate token encryption',()=>{
  const key=randomBytes(32),sealed=sealInstagramToken('test-token',key,'workspace','123456');
  assert.equal(openInstagramToken(sealed,key,'workspace','123456'),'test-token');
  assert.throws(()=>openInstagramToken(sealed,key,'other','123456'));
  assert.throws(()=>openToken(sealed,key,'workspace','123456'));
  const item={sender:{id:'654321'},recipient:{id:'123456'},timestamp:Date.now(),message:{mid:'mid.1',text:'Hello'}};
  const payload=(items)=>({object:'instagram',workspace:'untrusted',entry:[{id:'123456',messaging:items}]});
  const events=instagramEvents(payload([item,{...item,message:{mid:'mid.2',is_echo:true}},{...item,message:{mid:'mid.3',attachments:[{}]}},{...item,message:{mid:'mid.4',is_deleted:true}}]));
  assert.equal(events.length,3);assert.equal(events[0].body,'Hello');assert.equal(events[0].workspace,undefined);
  assert.equal(events[1].kind,'unsupported');assert.equal(events[2].event,'delete');
  assert.throws(()=>instagramEvents(payload([{...item,recipient:{id:'999999'}}])));
  assert.throws(()=>instagramEvents(payload([{...item,timestamp:Date.now()+86400000}])));
  assert.deepEqual(instagramEvents({object:'whatsapp_business_account'}),[]);
});

test('Instagram field/value notifications preserve message validation and expose only fixed diagnostic counts',()=>{
  const item={sender:{id:'654321'},recipient:{id:'123456'},timestamp:Date.now(),message:{mid:'mid.private',text:'private-message-text'}};
  const payload={object:'instagram',entry:[{id:'123456',changes:[{field:'messages',value:item},{field:'comments',value:item},{field:'messages',value:{...item,message:{...item.message,is_echo:true}}}]}]};
  const events=instagramEvents(payload);
  assert.equal(events.length,1);assert.equal(events[0].account_id,'123456');assert.equal(events[0].from,'654321');assert.equal(events[0].body,'private-message-text');
  assert.deepEqual(events,instagramEvents({object:'instagram',entry:[{id:'123456',messaging:[item]}]}));
  const stats=instagramWebhookStats(payload);
  assert.deepEqual(stats,{objectType:'instagram',entries:1,messagingEvents:0,messageChanges:2,otherChanges:1,standbyEvents:0,echoEvents:1,selfEvents:0,fieldNamesOnly:0,skippedEntries:0});
  for(const value of ['123456','654321','mid.private','private-message-text','comments'])assert.ok(!JSON.stringify(stats).includes(value));
  const field=(value)=>({object:'instagram',entry:[{id:'123456',changes:[{field:'messages',value}]}]});
  assert.throws(()=>instagramEvents(field({...item,recipient:{id:'999999'}})));
  assert.throws(()=>instagramEvents(field({...item,timestamp:Date.now()+86400000})));
  assert.equal(instagramEvents(field({...item,message:{mid:'mid.delete',is_deleted:true}}))[0].event,'delete');
  assert.deepEqual(instagramEvents(field({...item,sender:{id:'123456'}})),[]);
  assert.deepEqual(instagramEvents({object:'instagram',entry:[{id:'123456',standby:[item],changes:[{field:'message_edit',value:item}]}]}),[]);
  assert.equal(instagramWebhookStats({object:'private-value',entry:null}).objectType,'other');
});

test('Instagram scopes webhook entries to stored accounts before validating samples and normalizes timestamp encodings',()=>{
  const allowed=new Set(['123456']),seconds=1527459824,milliseconds=seconds*1000;
  const item={sender:{id:'654321'},recipient:{id:'123456'},timestamp:milliseconds,message:{mid:'mid.real',text:'Real message'}};
  const payload=(value)=>({object:'instagram',entry:[{id:'123456',changes:[{field:'messages',value}]}]});
  for(const timestamp of [seconds,String(seconds),milliseconds,String(milliseconds)]){
    assert.equal(instagramEvents(payload({...item,timestamp}),allowed)[0].timestamp,new Date(milliseconds).toISOString());
  }
  for(const timestamp of [NaN,Infinity,-1,1.5,'1e9','1527459824.0',' 1527459824','',null,Number.MAX_SAFE_INTEGER,Date.now()+600000,String(Math.ceil(Date.now()/1000)+600)]){
    assert.throws(()=>instagramEvents(payload({...item,timestamp}),allowed),error=>error instanceof InstagramEventError&&error.reason==='timestamp');
  }
  const unknown={id:'0',changes:[{field:'messages',value:{sender:{id:'12334'},recipient:{id:'23245'},timestamp:'1527459824',message:{mid:'random_mid',text:'random_text'}}}]};
  const other={id:'999999',messaging:[{message:{mid:'not-a-connected-account'}}]};
  const mixed={object:'instagram',entry:[unknown,other,...payload(item).entry]};
  assert.deepEqual(instagramWebhookAccountIds(mixed),['999999','123456']);
  assert.equal(instagramEvents(mixed,allowed).length,1);
  assert.equal(instagramWebhookStats(mixed,allowed).skippedEntries,2);
  assert.deepEqual(instagramEvents({object:'instagram',entry:[unknown]},allowed),[]);
  assert.throws(()=>instagramEvents({object:'instagram',entry:[unknown]}),error=>error.reason==='account');
  assert.throws(()=>instagramEvents(payload({...item,recipient:{id:'999999'}}),allowed),error=>error.reason==='participants');
  const admin={message:{admin_text:'Account handover notification'}};
  const adminMixed={object:'instagram',entry:[{id:'123456',messaging:[admin,item]}]};
  assert.equal(instagramEvents(adminMixed,allowed).length,1);
  assert.equal(instagramEvents(payload({...item,message:{...item.message,admin_text:'Metadata'}}),allowed).length,1);
  for(const message of [{admin_text:'Metadata',text:'Customer text'},{admin_text:'Metadata',attachments:[]},{admin_text:'Metadata',is_deleted:true}]){
    assert.throws(()=>instagramEvents(payload({...item,message}),allowed),error=>error.reason==='message_id');
  }
});

test('Instagram webhook account lookup is bounded, read-only and includes the subscribe/activate interval',async()=>{
  const store=new InstagramStore({}),queries=[];
  store.service=()=>({from(table){
    const call={table};queries.push(call);
    const query={select(columns){call.columns=columns;return query;},eq(column,value){call[column]=value;return query;},in(column,values){
      call[column]=values;
      if(column==='status')return query;
      return Promise.resolve({data:values.map(external_account_id=>({external_account_id})),error:null});
    }};
    return query;
  }});
  assert.equal((await store.routableWebhookAccounts([])).size,0);assert.equal(queries.length,0);
  const ids=Array.from({length:201},(_,index)=>String(100000+index));
  const result=await store.routableWebhookAccounts([...ids,ids[0]]);
  assert.equal(result.size,201);assert.equal(queries.length,3);
  for(const query of queries){assert.equal(query.table,'channel_connections');assert.equal(query.columns,'external_account_id');assert.equal(query.channel,'Instagram');assert.deepEqual(query.status,['connected','connecting']);assert.ok(query.external_account_id.length<=100);}
  await assert.rejects(store.routableWebhookAccounts(['0']),/Invalid Instagram account selection/);
  await assert.rejects(store.routableWebhookAccounts(Array.from({length:1001},(_,index)=>String(100000+index))),/Invalid Instagram account selection/);
  assert.equal(queries.length,3);
});

test('Instagram provider exchanges only server-side, validates granted permissions and account identity, subscribes and sends',async()=>{
  const previousFetch=globalThis.fetch,previous={...process.env};
  Object.assign(process.env,{INSTAGRAM_APP_ID:'123456',INSTAGRAM_APP_SECRET:'fixture-secret',INSTAGRAM_GRAPH_API_VERSION:'v27.0',INSTAGRAM_REDIRECT_URI:'https://app.example/instagram/callback'});
  const grantedScopes=['instagram_business_basic','instagram_business_manage_messages','instagram_business_manage_comments','instagram_business_content_publish','instagram_business_manage_insights'];
  let permissions=grantedScopes.join(','),profileId='987654',badSubscription=false,timeout=false;
  const calls=[];
  globalThis.fetch=async(url,options={})=>{
    calls.push({url:new URL(url),options});
    if(timeout)throw Error('sensitive network error');
    const path=new URL(url).pathname;
    if(path==='/oauth/access_token')return Response.json({data:[{access_token:'short-fixture-token',user_id:'987654',permissions}]});
    if(path==='/access_token')return Response.json({access_token:'long-fixture-token',expires_in:5184000});
    if(path==='/v27.0/me')return Response.json({id:profileId,user_id:'123456789',username:'fixture',account_type:'BUSINESS'});
    if(path.endsWith('/subscribed_apps'))return Response.json({success:!badSubscription});
    if(path.endsWith('/messages'))return Response.json({message_id:'mid.out',recipient_id:'654321'});
    throw Error('Unexpected provider endpoint');
  };
  try{
    const provider=new InstagramProvider(),url=new URL(provider.authorizationUrl('state'));
    assert.equal(url.searchParams.get('state'),'state');assert.equal(url.searchParams.get('client_id'),'123456');assert.ok(!url.toString().includes('secret'));
    assert.equal(url.origin,'https://www.instagram.com');assert.equal(url.pathname,'/oauth/authorize');
    assert.equal(url.searchParams.get('redirect_uri'),process.env.INSTAGRAM_REDIRECT_URI);assert.equal(url.searchParams.get('response_type'),'code');
    assert.equal(url.searchParams.get('force_reauth'),'false');assert.equal(url.searchParams.get('enable_fb_login'),'false');
    assert.deepEqual(url.searchParams.get('scope').split(','),grantedScopes);
    assert.equal(url.searchParams.has('username'),false);
    const result=await provider.exchange('one-time-code');assert.equal(result.accountId,'123456789');assert.equal(result.providerUserId,'987654');assert.equal(result.token,'long-fixture-token');
    assert.equal(calls[0].options.body.get('code'),'one-time-code');assert.equal(calls[0].options.body.get('redirect_uri'),process.env.INSTAGRAM_REDIRECT_URI);
    await provider.subscribe(result.token,result.accountId);assert.equal(await provider.send(result.token,result.accountId,'654321','Reply'),'mid.out');
    const send=calls.at(-1);assert.equal(send.url.hostname,'graph.instagram.com');assert.equal(send.options.headers.Authorization,'Bearer long-fixture-token');assert.deepEqual(JSON.parse(send.options.body),{recipient:{id:'654321'},message:{text:'Reply'}});
    permissions='instagram_business_basic';await assert.rejects(provider.exchange('code'),/required account/);
    permissions=grantedScopes.join(',');profileId='999999';await assert.rejects(provider.exchange('code'),/inconsistent account/);
    badSubscription=true;await assert.rejects(provider.subscribe('token','123456'));
    timeout=true;await assert.rejects(provider.send('token','123456','654321','hello'),error=>error.uncertain===true&&!error.message.includes('sensitive'));
  }finally{globalThis.fetch=previousFetch;for(const key of Object.keys(process.env))if(!(key in previous))delete process.env[key];Object.assign(process.env,previous);}
});

test('Instagram preserves large numeric IDs and rejects mismatched or unconfirmed accounts without logging credentials',async()=>{
  const previousFetch=globalThis.fetch,previous={...process.env};
  Object.assign(process.env,{INSTAGRAM_APP_ID:'123456',INSTAGRAM_APP_SECRET:'fixture-secret',INSTAGRAM_GRAPH_API_VERSION:'v27.0',INSTAGRAM_REDIRECT_URI:'https://app.example/instagram/callback'});
  const scopes=['instagram_business_basic','instagram_business_manage_messages','instagram_business_manage_comments','instagram_business_content_publish','instagram_business_manage_insights'];
  const appScopedId='9007199254740993',accountId='17841400000000001',logs=[];
  let returnedId=appScopedId,accountType='Business',wrapped=true,numeric=true;
  globalThis.fetch=async url=>{
    const path=new URL(url).pathname;
    if(path==='/oauth/access_token')return new Response(`{"access_token":"short-fixture-token","user_id":${numeric?appScopedId:JSON.stringify(appScopedId)},"permissions":${JSON.stringify(scopes)}}`);
    if(path==='/access_token')return Response.json({access_token:'long-fixture-token',expires_in:5184000});
    if(path==='/v27.0/me'){
      const profile=`{"id":${JSON.stringify(returnedId)},"user_id":${numeric?accountId:JSON.stringify(accountId)},"username":"chosen_account","account_type":${JSON.stringify(accountType)}}`;
      return new Response(wrapped?`{"data":[${profile}]}`:profile);
    }
    throw Error('Unexpected provider request');
  };
  try{
    const provider=new InstagramProvider();provider.logger.warn=value=>logs.push(value);
    for(const type of ['Business','Media_Creator']){
      accountType=type;
      for(const representation of [true,false]){
        numeric=representation;wrapped=representation;
        const result=await provider.exchange('fixture-code');assert.equal(result.providerUserId,appScopedId);assert.equal(result.accountId,accountId);
      }
    }
    assert.equal(logs.length,0);
    returnedId='9007199254740992';await assert.rejects(provider.exchange('fixture-code'),/inconsistent account/);
    assert.equal(JSON.parse(logs.at(-1)).authorizationIdMatches,false);
    returnedId=appScopedId;accountType='PERSONAL';await assert.rejects(provider.exchange('fixture-code'),/professional account/);
    accountType=null;await assert.rejects(provider.exchange('fixture-code'),/did not confirm this account type/);
    assert.ok(!logs.join('').includes(appScopedId)&&!logs.join('').includes(accountId));
    assert.ok(!logs.join('').includes('chosen_account')&&!logs.join('').includes('fixture-token'));
  }finally{globalThis.fetch=previousFetch;for(const key of Object.keys(process.env))if(!(key in previous))delete process.env[key];Object.assign(process.env,previous);}
});

test('Instagram database enforces workspace/role boundaries, nonce ownership, retry safety, expiry and disconnection',async()=>{
  const db=new PGlite();
  try{
    await db.exec(`create role anon;create role authenticated;create role service_role;create schema auth;
      create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz);
      create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
      grant usage on schema auth to authenticated;grant execute on function auth.uid() to authenticated;`);
    const directory=new URL('../supabase/migrations/',import.meta.url);
    for(const file of (await readdir(directory)).filter(file=>file.endsWith('.sql')).sort())await db.exec(await readFile(new URL(file,directory),'utf8'));
    const a=randomUUID(),b=randomUUID(),viewer=randomUUID();
    await db.query('insert into auth.users(id) values($1),($2),($3)',[a,b,viewer]);
    async function asUser(user,role='authenticated'){
      await db.exec('reset role');await db.query("select set_config('request.jwt.claim.sub',$1,false)",[user||'']);
      await db.query("select set_config('request.jwt.claims',$1,false)",[JSON.stringify({role,sub:user})]);await db.exec('set role '+role);
    }
    async function rpc(name,args){const entries=Object.entries(args);return (await db.query(`select public.${name}(${entries.map((_,i)=>'$'+(i+1)).join(',')}) result`,entries.map(([,v])=>v))).rows[0].result;}
    async function server(action,payload={}){await asUser(null,'service_role');return rpc('instagram_server',{action,payload:JSON.stringify(payload)});}
    await asUser(a);const wa=(await db.query("select public.create_workspace('Instagram A') id")).rows[0].id;
    await asUser(b);const wb=(await db.query("select public.create_workspace('Instagram B') id")).rows[0].id;
    await db.exec('reset role');await db.query("insert into public.workspace_members(workspace_id,user_id,role) values($1,$2,'viewer')",[wa,viewer]);
    await asUser(a);await rpc('instagram_begin_signup',{target:wa,nonce:'a'.repeat(64)});
    await asUser(b);await assert.rejects(rpc('instagram_consume_signup',{target:wa,nonce:'a'.repeat(64)}),/owners/);
    await asUser(a);await rpc('instagram_consume_signup',{target:wa,nonce:'a'.repeat(64)});await assert.rejects(rpc('instagram_consume_signup',{target:wa,nonce:'a'.repeat(64)}),/expired/);
    await assert.rejects(rpc('instagram_server',{action:'health'}),/permission denied/);
    await assert.rejects(db.query('select * from private.instagram_credentials'),/permission denied/);
    const credential={workspace:wa,user:a,account_id:'123456',display_name:'business',provider_user_id:'888888',authorization_id:randomUUID(),encrypted_token:'encrypted-credential-longer-than-thirty-characters',expires_at:new Date(Date.now()+86400000).toISOString()};
    const connection=await server('connect',credential);
    await server('activate',{workspace:wa,user:a,connection:connection.id,authorization_id:credential.authorization_id});
    await assert.rejects(server('connect',{...credential,workspace:wb,user:b}),/already linked/);
    await server('reauthorize',{workspace:wa,connection:connection.id,authorization_id:randomUUID()});
    assert.ok(await server('credential',{workspace:wa,connection:connection.id}));
    const inbound={account_id:'123456',from:'654321',id:'mid.1',event:'message',kind:'text',body:'Hello',timestamp:new Date().toISOString(),workspace:wb};
    await server('inbound',{events:[inbound,inbound,{...inbound,account_id:'999999',id:'ignored'}]});
    await asUser(a);const thread=(await db.query('select * from public.conversations')).rows[0];assert.equal(thread.workspace_id,wa);
    assert.equal((await db.query('select * from public.messages')).rows.length,1);
    assert.equal((await db.query('select marketing_whatsapp,marketing_email from public.contacts')).rows[0].marketing_whatsapp,false);
    await asUser(b);assert.equal((await db.query('select * from public.messages')).rows.length,0);
    await assert.rejects(rpc('instagram_prepare_send',{workspace:wa,thread:thread.id,request:randomUUID(),body:'No'}),/role cannot/);
    await asUser(viewer);await assert.rejects(rpc('instagram_begin_signup',{target:wa,nonce:'b'.repeat(64)}),/owners/);
    await assert.rejects(rpc('instagram_prepare_send',{workspace:wa,thread:thread.id,request:randomUUID(),body:'No'}),/role cannot/);
    await asUser(a);const send={workspace:wa,thread:thread.id,request:randomUUID(),body:'Reply'};
    assert.equal((await rpc('instagram_prepare_send',send)).created,true);assert.equal((await rpc('instagram_prepare_send',send)).created,false);
    await assert.rejects(rpc('instagram_prepare_send',{...send,body:'Different'}),/does not match/);
    assert.equal((await server('finish_send',{workspace:wa,request:send.request,status:'accepted',provider_id:'mid.out'})).delivery_status,'accepted');
    await db.exec('reset role');await db.query("update public.conversations set last_inbound_at=now()-interval '25 hours' where id=$1",[thread.id]);
    await asUser(a);await assert.rejects(rpc('instagram_prepare_send',{...send,request:randomUUID()}),/must message you again/);
    await server('inbound',{events:[{...inbound,event:'delete'}]});await server('inbound',{events:[inbound]});
    await asUser(a);assert.equal((await db.query("select kind from public.messages where direction='inbound'")).rows[0].kind,'deleted');
    await server('inbound',{events:[{...inbound,id:'delete-first',event:'delete'},{...inbound,id:'delete-first'}]});
    await asUser(a);assert.equal((await db.query('select * from public.messages')).rows.length,2);
    await db.exec('reset role');await db.query("update private.instagram_credentials set expires_at=now()-interval '1 minute'");
    assert.equal(await server('credential',{workspace:wa,connection:connection.id}),null);
    await server('inbound',{events:[{...inbound,id:'expired'}]});await asUser(a);assert.equal((await db.query('select * from public.messages')).rows.length,2);
    const deletion=await server('delete_request',{user_id:'888888'});assert.equal(deletion.status,'pending');
    assert.equal((await server('deletion_status',{id:deletion.id})).status,'pending');
    await asUser(a);assert.equal((await db.query('select status from public.channel_connections')).rows[0].status,'disconnected');
    await assert.rejects(server('connect',{...credential,workspace:wb,user:b}),/already linked/);
  }finally{await db.close();}
});
