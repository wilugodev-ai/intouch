import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {createHmac,randomBytes,randomUUID} from 'node:crypto';
const require=createRequire(new URL('../apps/api/package.json',import.meta.url));require('reflect-metadata');
const {InstagramUnifiedProvider}=require('./dist/instagram-unified-provider');
const {InstagramFailure}=require('./dist/instagram-provider');
const {InstagramController,InstagramUnifiedWebhookController}=require('./dist/instagram');
const {InstagramStore}=require('./dist/instagram-store');
const {sealInstagramUnifiedToken,openInstagramUnifiedToken,openInstagramToken}=require('./dist/instagram-rules');
const {HttpException,ServiceUnavailableException}=require('@nestjs/common');
const parent='3298543490345785',account='17840000000000001',peer='98760000000000001';
function env(){const previous={};for(const key of ['META_APP_ID','META_APP_SECRET','INSTAGRAM_WEBHOOK_VERIFY_TOKEN'])previous[key]=process.env[key];Object.assign(process.env,{META_APP_ID:parent,META_APP_SECRET:'parent-test-secret',INSTAGRAM_WEBHOOK_VERIFY_TOKEN:'test-verify'});return()=>{for(const [key,value] of Object.entries(previous)){if(value===undefined)delete process.env[key];else process.env[key]=value;}};}

test('Unified credentials are bound to workspace, native account, issuer and a separate crypto namespace',()=>{
  const key=randomBytes(32),cipher=sealInstagramUnifiedToken('fixture',key,'workspace',account,parent);
  assert.equal(openInstagramUnifiedToken(cipher,key,'workspace',account,parent),'fixture');
  assert.throws(()=>openInstagramUnifiedToken(cipher,key,'other',account,parent));assert.throws(()=>openInstagramUnifiedToken(cipher,key,'workspace',peer,parent));assert.throws(()=>openInstagramUnifiedToken(cipher,key,'workspace',account,'111111'));assert.throws(()=>openInstagramToken(cipher,key,'workspace',account));
});
test('Unified provider pins Facebook v27, adds parent proof, and reports sanitized provider errors',async()=>{
  const restore=env(),previous=globalThis.fetch;let requests=0;
  try{
    globalThis.fetch=async(url,options)=>{requests++;const u=new URL(url);assert.equal(u.origin,'https://graph.facebook.com');assert.equal(u.pathname,`/v27.0/${account}/messages`);assert.ok(!u.toString().includes('private-token'));assert.equal(u.searchParams.get('appsecret_proof'),createHmac('sha256','parent-test-secret').update('private-token').digest('hex'));assert.equal(options.redirect,'error');assert.equal(options.headers.Authorization,'Bearer private-token');assert.deepEqual(JSON.parse(options.body),{recipient:{id:peer},message:{text:'Approved reply'}});return Response.json({message_id:'unified-mid'});};
    const provider=new InstagramUnifiedProvider();assert.equal(await provider.send('private-token',account,peer,'Approved reply'),'unified-mid');assert.equal(requests,1);
    await assert.rejects(provider.send('private-token',account,account,'self'),InstagramFailure);assert.equal(requests,1);
    globalThis.fetch=async()=>Response.json({error:{code:190,error_subcode:463,is_transient:false,message:'private-provider-error',fbtrace_id:'private-trace'}},{status:401});
    await assert.rejects(provider.graph('/me','private-token'),error=>error instanceof InstagramFailure&&error.httpStatus===401&&error.code===190&&error.subcode===463&&!String(error).includes('private'));
  }finally{globalThis.fetch=previous;restore();}
});
test('Unified recovery accepts oversized provider pages while processing only twenty items locally',async()=>{
  const restore=env(),previous=globalThis.fetch,now=new Date(Date.now()-60000).toISOString();let calls=0;
  try{
    const message=n=>({id:`unified.${n}`,created_time:now,from:{id:peer},to:{data:[{id:account}]},message:`message ${n}`});
    globalThis.fetch=async(url,options)=>{calls++;const u=new URL(url);assert.equal(u.origin,'https://graph.facebook.com');assert.equal(options.method,'GET');
      if(u.pathname.endsWith('/conversations'))return Response.json({data:[{id:'thread:one'}]});
      assert.equal(u.pathname,'/v27.0/thread%3Aone/messages');assert.equal(u.searchParams.get('limit'),'20');return Response.json({data:Array.from({length:21},(_,n)=>message(n)),paging:{next:'https://untrusted.invalid/never-follow'}});
    };
    const provider=new InstagramUnifiedProvider(),result=await provider.recentIncoming('fixture',account);assert.equal(calls,2);assert.equal(result.events.length,20);assert.equal(result.conversationCount,1);assert.equal(result.hasMore,true);assert.ok(result.events.every(event=>event.from===peer&&event.account_id===account));
    calls=0;globalThis.fetch=async url=>{calls++;return new URL(url).pathname.endsWith('/conversations')?Response.json({data:Array.from({length:21},(_,n)=>({id:`thread-${n}`}))}):Response.json({data:[message(calls)]});};
    const bounded=await provider.recentIncoming('fixture',account);assert.equal(calls,21);assert.equal(bounded.conversationCount,20);assert.equal(bounded.events.length,20);assert.equal(bounded.hasMore,true);
  }finally{globalThis.fetch=previous;restore();}
});
test('Unified recovery takes optional peer usernames only from an unambiguous conversation on the exact account',async()=>{
  const provider=new InstagramUnifiedProvider(),now=new Date(Date.now()-60000).toISOString();let calls=0;
  const run=async participants=>{calls=0;provider.graph=async path=>{calls++;if(path.includes('/conversations?')){assert.equal(new URL('https://graph.facebook.com'+path).searchParams.get('fields'),'id,updated_time,participants{id,username}');return {data:[{id:'thread',participants}]};}return {data:[{id:'real-mid',created_time:now,from:{id:peer},to:{data:[{id:account}]},message:'Incoming'}]};};return provider.recentIncoming('fixture',account);};
  const result=await run({data:[{id:account,username:'own_account'},{id:peer,username:'customer.name'}]});assert.deepEqual(result.profiles,[{id:peer,username:'customer.name'}]);assert.equal(result.events.length,1);assert.equal(calls,2);assert.equal(result.events[0].from,peer);
  for(const participants of [undefined,null,{data:[]},{data:'invalid'},{data:[null,{id:peer,username:'customer'}]},{data:[{id:'111111',username:'not_our_account'},{id:peer,username:'customer'}]},{data:[{id:account},{id:peer,username:'invalid name'}]},{data:[{id:account},{id:account,username:'own_account'}]}]){const result=await run(participants);assert.deepEqual(result.profiles,[]);assert.equal(result.events.length,1);assert.equal(calls,2);}
  provider.graph=async path=>path.includes('/conversations?')?{data:[{id:'one',participants:{data:[{id:account},{id:peer,username:'first'}]}},{id:'two',participants:{data:[{id:account},{id:peer,username:'conflicting'}]}}]}:{data:[]};assert.deepEqual((await provider.recentIncoming('fixture',account)).profiles,[]);
});

test('Unified recovery never imports outbound or other-account messages and distinguishes malformed collections',async()=>{
  const restore=env(),previous=globalThis.fetch,provider=new InstagramUnifiedProvider();let stage=0;
  try{
    globalThis.fetch=async url=>new URL(url).pathname.endsWith('/conversations')?Response.json({data:[{id:'thread'}]}):Response.json({data:[{id:'outbound',from:{id:account},to:{data:[{id:peer}]}},{id:'elsewhere',from:{id:peer},to:{data:[{id:'111111'}]}}]});
    assert.equal((await provider.recentIncoming('fixture',account)).events.length,0);
    globalThis.fetch=async()=>Response.json(stage++===0?{data:[],paging:{next:'https://untrusted.invalid',cursors:{after:'cursor'}}}:{data:[]});
    assert.equal((await provider.recentIncoming('fixture',account)).hasMore,false);
    globalThis.fetch=async()=>Response.json({});await assert.rejects(provider.recentIncoming('fixture',account),InstagramFailure);
  }finally{globalThis.fetch=previous;restore();}
});
test('Unified recovery retains validated messages only when its own deadline interrupts a later fetch',async()=>{
  const originalNow=Date.now,base=originalNow();let clock=base;
  Date.now=()=>clock;
  const run=async(error,elapsed)=>{
    clock=base;let calls=0;const provider=new InstagramUnifiedProvider();
    provider.graph=async()=>{
      calls++;if(calls===1)return {data:[{id:'first-thread'},{id:'later-thread'}]};
      if(calls===2)return {data:[{id:'validated-mid',created_time:new Date(base-60000).toISOString(),from:{id:peer},to:{data:[{id:account}]},message:'Validated incoming'}]};
      clock=base+elapsed;throw error;
    };
    const result=await provider.recentIncoming('fixture',account);assert.equal(calls,3);return result;
  };
  try{
    const partial=await run(new InstagramFailure(0,true),20001);assert.equal(partial.events.length,1);assert.equal(partial.events[0].id,'validated-mid');assert.equal(partial.hasMore,true);
    for(const [error,elapsed] of [[new InstagramFailure(0,true),1000],[new InstagramFailure(190,false,{httpStatus:401}),20001],[new InstagramFailure(2,true,{httpStatus:500}),20001],[new InstagramFailure(0,true,{httpStatus:200}),20001]])await assert.rejects(run(error,elapsed),failure=>failure===error);
  }finally{Date.now=originalNow;}
});
test('bound sync/replies select only Unified credentials, preserve idempotency, and never fall back after expiry',async()=>{
  const restore=env(),workspace=randomUUID(),connection=randomUUID(),thread=randomUUID(),key=randomBytes(32),messages=new Map();let sent=0,ingested=0,enriched=0,emptyScan=false,legacyCalls=0,expired=false,rotated=false,connectionStatus='connecting',boundSelection=0;
  const route={route:'unified',connection_id:connection,status:'connected',parent_app_id:parent,account_id:account,authorization_id:randomUUID(),expires_at:new Date(Date.now()+86400000).toISOString()};
  const credential={...route,encrypted_token:sealInstagramUnifiedToken('unified-fixture',key,workspace,account,parent)};
  const client={from(table){let selectedStatus,includeBound=false;const q={select(){return q;},eq(key,value){if(key==='status')selectedStatus=value;return q;},or(filter){assert.equal(filter,`status.eq.connected,id.in.(${connection})`);includeBound=true;boundSelection++;return q;},order(){return q;},limit(){return Promise.resolve({data:table==='channel_connections'&&(includeBound||selectedStatus===connectionStatus)?[{id:connection,status:connectionStatus}]:[],error:null});},maybeSingle(){return Promise.resolve({data:{connection_id:connection,last_inbound_at:new Date().toISOString(),channel_connections:{status:'reauthorize'}},error:null});},range(){return Promise.resolve({data:[],error:null,count:0});}};return q;}};
  const store={key:()=>key,ready:async()=>true,unifiedRoutes:async()=>[{...route,status:expired?'reauthorize':'connected'}],unifiedUsable:r=>r.status==='connected'&&r.parent_app_id===parent&&Date.parse(r.expires_at)>Date.now(),access:async(_workspace,auth)=>{if(auth==='Bearer viewer')throw new HttpException('Denied',403);return {client,user:{id:'owner'}};},server:async()=>{legacyCalls++;throw Error('Legacy route must not run');},userRpc:async(_client,name,args)=>{assert.equal(name,'instagram_unified_prepare_send');if(messages.has(args.request_id))return {created:false,message:messages.get(args.request_id)};if(expired)throw new HttpException('Expired',400);messages.set(args.request_id,{delivery_status:'sending'});return {created:true,connection_id:connection,recipient:peer,authorization_id:route.authorization_id};},unified:async(action,payload)=>{
    if(action==='credential')return expired?{...route,status:'reauthorize'}:rotated?{...credential,authorization_id:'new-authorization'}:credential;
    if(action==='inbound'){assert.equal(payload.parent_app_id,parent);assert.equal(payload.authorization_id,route.authorization_id);ingested+=payload.events.length;return {};}
    if(action==='profiles'){assert.equal(payload.parent_app_id,parent);assert.equal(payload.account_id,account);assert.equal(payload.connection,connection);assert.equal(payload.workspace,workspace);assert.equal(payload.user,'owner');assert.equal(payload.authorization_id,route.authorization_id);assert.deepEqual(payload.profiles,[{id:peer,username:'real_customer'}]);enriched++;return {updated:1};}
    if(action==='finish_send'){const result={delivery_status:payload.status,error_code:payload.error_code};messages.set(payload.request,result);return result;}
    throw Error('Unexpected action');
  }};
  const provider={recentIncoming:async(token,id)=>{assert.equal(token,'unified-fixture');assert.equal(id,account);return {events:emptyScan?[]:[{id:'real'}],conversationCount:1,hasMore:false,profiles:[{id:peer,username:'real_customer'}]};},send:async(token,id,recipient)=>{assert.equal(token,'unified-fixture');assert.equal(id,account);assert.equal(recipient,peer);sent++;return 'sent-mid';}};
  const controller=new InstagramController(store,{}, {check:()=>{}},provider);controller.logger={log:()=>{}};
  try{
    assert.equal((await controller.sync(workspace,'Bearer owner')).accounts[0].received,1);assert.equal(ingested,1);assert.equal(boundSelection,1);
    assert.equal(enriched,1);emptyScan=true;controller.syncAttempts.clear();assert.equal((await controller.sync(workspace,'Bearer owner')).accounts[0].received,0);assert.equal(enriched,2);assert.equal(ingested,1);
    const request={requestId:randomUUID(),body:'Approved reply'};assert.equal((await controller.send(workspace,thread,request,'Bearer owner')).delivery_status,'accepted');await controller.send(workspace,thread,request,'Bearer owner');assert.equal(sent,1);
    assert.equal((await controller.messages(workspace,thread,undefined,'Bearer owner')).canReply,true);
    rotated=true;const changed=await controller.send(workspace,thread,{requestId:randomUUID(),body:'Stale authorization'},'Bearer owner');assert.equal(changed.delivery_status,'failed');assert.equal(changed.error_code,'authorization_changed');assert.equal(sent,1);rotated=false;
    connectionStatus='connected';expired=true;controller.syncAttempts.clear();const sync=await controller.sync(workspace,'Bearer owner');assert.ok(sync.accounts[0].problem.includes('renewed'));assert.equal(ingested,1);assert.equal((await controller.messages(workspace,thread,undefined,'Bearer owner')).canReply,false);
    await assert.rejects(controller.send(workspace,thread,{requestId:randomUUID(),body:'Blocked'},'Bearer owner'));assert.equal(sent,1);assert.equal(legacyCalls,0);
  }finally{restore();}
});
test('Unified webhook requires parent signature and matching immutable route before persistence',async()=>{
  const restore=env();let persisted=0,fail=false;const controller=new InstagramUnifiedWebhookController({unified:async(action,payload)=>{
    if(action==='routable')return payload.account_ids.includes(account)?[{account_id:account,parent_app_id:parent}]:[];
    assert.equal(action,'inbound');assert.equal(payload.parent_app_id,parent);if(fail)throw new ServiceUnavailableException('Unavailable');persisted+=payload.events.length;return {};
  }});controller.logger={log:()=>{},warn:()=>{}};
  const body={object:'instagram',entry:[{id:account,messaging:[{sender:{id:peer},recipient:{id:account},timestamp:Date.now(),message:{mid:'real-unified-mid',text:'Message'}}]}]};
  const invoke=async(value,secret='parent-test-secret')=>{const rawBody=Buffer.from(JSON.stringify(value)),signature='sha256='+createHmac('sha256',secret).update(rawBody).digest('hex');return controller.webhook({rawBody},signature,value);};
  try{
    assert.equal(controller.verify('subscribe','test-verify','123'),'123');await assert.rejects(invoke(body,'child-secret'),error=>error.getStatus()===401);assert.equal(persisted,0);
    await invoke(body);assert.equal(persisted,1);await invoke({...body,entry:[{id:'999999',messaging:[{timestamp:'bad'}]}]});assert.equal(persisted,1);
    const invalid=structuredClone(body);invalid.entry[0].messaging[0].timestamp='bad';await assert.rejects(invoke(invalid),error=>error.getStatus()===400);
    fail=true;await assert.rejects(invoke(body),error=>error.getStatus()===503);
  }finally{restore();}
});
