import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {randomBytes,randomUUID,createHmac} from 'node:crypto';
const require=createRequire(new URL('../apps/api/package.json',import.meta.url));require('reflect-metadata');
const {HttpException}=require('@nestjs/common');
const {InstagramUnifiedAuthProvider,InstagramUnifiedAuthController,InstagramUnifiedPrivacyController}=require('./dist/instagram-unified-auth');
const {sealInstagramUnifiedPendingToken,openInstagramUnifiedPendingToken,openInstagramUnifiedToken}=require('./dist/instagram-rules');
const {InstagramFailure}=require('./dist/instagram-provider');
const {InstagramController}=require('./dist/instagram');
const parent='3298543490345785',config='1848538686298754',account='17840000000000001',account2='17840000000000002';
const token='EAA_unified_fixture_token_is_private',secret='fixture-parent-secret';
function configure(){const values={META_APP_ID:parent,META_APP_SECRET:secret,INSTAGRAM_UNIFIED_CONFIG_ID:config,INSTAGRAM_UNIFIED_REDIRECT_URI:'https://touchlumo.com/instagram/messaging/callback',WEB_ORIGIN:'https://touchlumo.com',META_PUBLIC_API_ORIGIN:'https://api.example.com'};const old={};for(const [key,value] of Object.entries(values)){old[key]=process.env[key];process.env[key]=value;}return ()=>{for(const [key,value] of Object.entries(old)){if(value===undefined)delete process.env[key];else process.env[key]=value;}};}

test('Unified OAuth pins parent configuration/callback and validates server token before discovering assets',async()=>{
  const restore=configure(),previous=globalThis.fetch,calls=[];const expiry=Math.floor(Date.now()/1000)+3600;
  globalThis.fetch=async(url,options)=>{const u=new URL(url);calls.push(u.pathname);assert.equal(u.origin,'https://graph.facebook.com');assert.equal(options.redirect,'error');assert.equal(options.method,undefined);assert.match(options.headers.Authorization,/^Bearer /);assert.equal(u.searchParams.get('appsecret_proof').length,64);
    if(u.pathname.endsWith('/oauth/access_token')){assert.equal(u.searchParams.get('redirect_uri'),process.env.INSTAGRAM_UNIFIED_REDIRECT_URI);assert.equal(u.searchParams.get('client_id'),parent);assert.equal(u.searchParams.get('code'),'fixture-code');return Response.json({access_token:token});}
    if(u.pathname.endsWith('/debug_token'))return Response.json({data:{app_id:parent,type:'SYSTEM_USER',user_id:'123456789012345',is_valid:true,expires_at:expiry,scopes:['instagram_basic','instagram_manage_messages','public_profile']}});
    if(u.pathname.endsWith('/me'))return Response.json({client_business_id:'234567890123456'});
    assert.equal(u.pathname,'/v27.0/me/assigned_instagram_accounts');return Response.json({data:[{id:account,username:'first_account'},{id:account2,username:'second_account'}]});
  };
  try{
    const provider=new InstagramUnifiedAuthProvider(),url=new URL(provider.authorizationUrl('a'.repeat(64)));assert.equal(url.origin,'https://www.facebook.com');assert.equal(url.pathname,'/v27.0/dialog/oauth');assert.equal(url.searchParams.get('config_id'),config);assert.equal(url.searchParams.get('response_type'),'code');assert.equal(url.searchParams.get('state'),'a'.repeat(64));
    const grant=await provider.exchange('fixture-code');assert.equal(calls.length,4);assert.equal(grant.accounts.length,2);assert.equal(grant.token,token);assert.equal(Date.parse(grant.expires_at),expiry*1000);
    process.env.INSTAGRAM_UNIFIED_REDIRECT_URI='https://other.example/instagram/messaging/callback';assert.equal(provider.configured(),false);assert.throws(()=>provider.authorizationUrl('a'.repeat(64)),error=>error.getStatus()===503);
  }finally{globalThis.fetch=previous;restore();}
});
test('Unified OAuth rejects wrong audience, user-token identity, missing scopes and unreported expiry',async()=>{
  const restore=configure(),previous=globalThis.fetch,base={app_id:parent,type:'SYSTEM_USER',user_id:'123456789012345',is_valid:true,expires_at:Math.floor(Date.now()/1000)+3600,scopes:['instagram_basic','instagram_manage_messages']};
  try{for(const changed of [{app_id:'999999'},{type:'USER'},{is_valid:false},{expires_at:0},{scopes:['instagram_basic']},{scopes:[...base.scopes,'business_management']}]){let calls=0;globalThis.fetch=async()=>{calls++;return Response.json(calls===1?{access_token:token}:{data:{...base,...changed}});};await assert.rejects(new InstagramUnifiedAuthProvider().exchange('code'),error=>error.getStatus()===400);assert.equal(calls,2);}}
  finally{globalThis.fetch=previous;restore();}
});
test('assigned account discovery stays on the fixed host and refuses incomplete/malformed account sets',async()=>{
  const restore=configure(),previous=globalThis.fetch;let calls=0;
  try{
    globalThis.fetch=async(url)=>{calls++;assert.equal(new URL(url).origin,'https://graph.facebook.com');return Response.json(calls===1?{data:[{id:account,username:'first'}],paging:{next:'https://evil.invalid/token',cursors:{after:'cursor'}}}:{data:[{id:account2,username:'second'}]});};assert.equal((await new InstagramUnifiedAuthProvider().accounts(token)).length,2);assert.equal(calls,2);
    globalThis.fetch=async()=>Response.json({data:[]});await assert.rejects(new InstagramUnifiedAuthProvider().accounts(token),error=>error.getStatus()===400);
    globalThis.fetch=async()=>Response.json({data:[{id:account,username:'bad account'}]});await assert.rejects(new InstagramUnifiedAuthProvider().accounts(token),InstagramFailure);
  }finally{globalThis.fetch=previous;restore();}
});
test('pending grant encryption cannot be replayed across selection, workspace or permanent account contexts',()=>{
  const key=randomBytes(32),workspace=randomUUID(),selection=randomUUID(),encrypted=sealInstagramUnifiedPendingToken(token,key,workspace,selection,parent);
  assert.equal(openInstagramUnifiedPendingToken(encrypted,key,workspace,selection,parent),token);
  for(const args of [[key,workspace,randomUUID(),parent],[key,randomUUID(),selection,parent],[key,workspace,selection,'999999']])assert.throws(()=>openInstagramUnifiedPendingToken(encrypted,...args));
  assert.throws(()=>openInstagramUnifiedToken(encrypted,key,workspace,account,parent));
});
test('configuration reports messaging and content readiness independently of generic connection status',async()=>{
  const content=randomUUID(),messaging=randomUUID(),expired=randomUUID();
  const rows=[content,messaging,expired].map(id=>({id,status:'connected',display_name:'fixture'}));
  const client={from(table){const query={select(){return query;},eq(){return query;},order(){return query;},limit(){return Promise.resolve({data:table==='channel_connections'?rows:[],error:null});}};return query;}};
  const store={access:async()=>({client,user:{id:'owner'},role:'owner'}),unifiedRoutes:async()=>[{connection_id:messaging,status:'connected'},{connection_id:expired,status:'reauthorize'}],unifiedUsable:row=>row.status==='connected',unifiedAuthReady:async()=>true,unifiedAuth:async action=>{assert.equal(action,'content_connections');return [{connection_id:content,connected:true},{connection_id:expired,connected:true}];},ready:async()=>true,contentReady:async()=>true};
  const controller=new InstagramController(store,{}, {check:()=>{}}, {}, {configured:()=>true});const result=await controller.configuration(randomUUID(),'Bearer owner');
  assert.equal(result.messagingEnabled,true);assert.deepEqual(result.connections.map(row=>[row.messagingStatus,row.contentConnected]),[['disconnected',true],['connected',false],['reauthorize',true]]);
});
test('owner OAuth consumes state once, exposes only assigned choices, and selects one account without browser tokens',async()=>{
  const restore=configure(),workspace=randomUUID(),connection=randomUUID(),owner=randomUUID(),key=randomBytes(32);let stateHash,consumed=false,exchangeCalls=0,pending,subscribed=0;
  const grant={token,parent_app_id:parent,config_id:config,system_user_id:'123456789012345',client_business_id:'234567890123456',expires_at:new Date(Date.now()+3600000).toISOString(),scopes:['instagram_basic','instagram_manage_messages'],accounts:[{id:account,username:'chosen_account'},{id:account2,username:'another_account'}]};
  const store={key:()=>key,unifiedAuthReady:async()=>true,access:async(_workspace,auth,role)=>{assert.equal(role,'owner');if(auth!=='Bearer owner')throw new HttpException('Denied',403);return {client:{},user:{id:owner}};},userRpc:async(_client,name,args)=>{if(name.endsWith('begin_signup')){stateHash=args.nonce_hash;return true;}if(args.nonce_hash!==stateHash||consumed)throw new HttpException('Expired',400);consumed=true;return true;},unifiedAuth:async(action,payload)=>{
    assert.equal(payload.workspace,workspace);assert.equal(payload.user,owner);
    if(action==='prepare'){assert.equal(payload.state_hash,stateHash);assert.ok(!JSON.stringify(payload).includes(token));pending=payload;return {selection_expires_at:new Date(Date.now()+120000).toISOString()};}
    if(action==='selection')return pending;
    if(action==='bind'){assert.equal(payload.selection,pending.selection_id);assert.equal(payload.account_id,account);assert.equal(openInstagramUnifiedToken(payload.encrypted_token,key,workspace,account,parent),token);pending=null;return {id:connection};}
    if(action==='activate')return {id:connection,display_name:'chosen_account',status:'connected',route:'unified'};
    throw Error('Unexpected operation');
  }};
  const provider={configured:()=>true,authorizationUrl:state=>'https://www.facebook.com/v27.0/dialog/oauth?state='+state,exchange:async()=>{exchangeCalls++;return grant;},accounts:async()=>grant.accounts};
  const messaging={graph:async(path,value,method,body)=>{assert.equal(path,`/${account}/subscribed_apps`);assert.equal(value,token);assert.equal(method,'POST');assert.deepEqual(body,{subscribed_fields:'messages'});subscribed++;return {success:true};}};
  const controller=new InstagramUnifiedAuthController(store,provider,messaging);
  try{
    await assert.rejects(controller.begin(workspace,'Bearer member'),error=>error.getStatus()===403);assert.equal(exchangeCalls,0);
    const start=await controller.begin(workspace,'Bearer owner');assert.match(start.state,/^[a-f0-9]{64}$/);
    const choice=await controller.connect(workspace,{state:start.state,code:'code'},'Bearer owner');assert.equal(choice.accounts.length,2);assert.ok(choice.expiresIn<=120);assert.ok(!JSON.stringify(choice).includes(token));assert.ok(!JSON.stringify(choice).includes('encrypted_token'));
    await assert.rejects(controller.connect(workspace,{state:start.state,code:'code'},'Bearer owner'));assert.equal(exchangeCalls,1);
    await assert.rejects(controller.select(workspace,{selectionId:choice.selectionId,accountId:'999999'},'Bearer owner'));assert.equal(subscribed,0);
    const connected=await controller.select(workspace,{selectionId:choice.selectionId,accountId:account},'Bearer owner');assert.equal(connected.route,'unified');assert.equal(subscribed,1);
    await assert.rejects(controller.select(workspace,{selectionId:choice.selectionId,accountId:account},'Bearer owner'));assert.equal(subscribed,1);
  }finally{restore();}
});
test('disconnect during asset verification prevents a rejected binding from subscribing externally',async()=>{
  const restore=configure(),workspace=randomUUID(),selection=randomUUID(),key=randomBytes(32);let disconnected=false,subscriptionCalls=0,cleanupCalls=0;
  const pending={parent_app_id:parent,accounts:[{id:account,username:'selected'}],encrypted_token:sealInstagramUnifiedPendingToken(token,key,workspace,selection,parent)};
  const store={key:()=>key,unifiedAuthReady:async()=>true,access:async()=>({user:{id:'owner'}}),unifiedAuth:async action=>{if(action==='selection')return pending;if(action==='bind'){assert.equal(disconnected,true);return null;}throw Error('Activation must not run');},unified:async()=>{cleanupCalls++;}};
  try{
    const controller=new InstagramUnifiedAuthController(store,{configured:()=>true,accounts:async()=>{disconnected=true;return pending.accounts;}},{graph:async()=>{subscriptionCalls++;return {success:true};}});
    await assert.rejects(controller.select(workspace,{selectionId:selection,accountId:account},'Bearer owner'),error=>error.getStatus()===400);
    assert.equal(subscriptionCalls,0);assert.equal(cleanupCalls,0);
  }finally{restore();}
});
test('subscription failure disables only the new authorization, never another grant or legacy content',async()=>{
  const restore=configure(),workspace=randomUUID(),selection=randomUUID(),connection=randomUUID(),key=randomBytes(32),calls=[];
  const pending={parent_app_id:parent,accounts:[{id:account,username:'selected'}],encrypted_token:sealInstagramUnifiedPendingToken(token,key,workspace,selection,parent)};
  const store={key:()=>key,unifiedAuthReady:async()=>true,access:async()=>({user:{id:'owner'}}),unifiedAuth:async(action,payload)=>{if(action==='selection')return pending;if(action==='bind'){calls.push(payload);return {id:connection};}throw Error('Activation must not run');},unified:async(action,payload)=>{assert.equal(action,'reauthorize');assert.equal(payload.authorization_id,calls[0].authorization_id);assert.equal(payload.connection,connection);calls.push(payload);}};
  try{const controller=new InstagramUnifiedAuthController(store,{configured:()=>true,accounts:async()=>pending.accounts},{graph:async()=>({success:false})});await assert.rejects(controller.select(workspace,{selectionId:selection,accountId:account},'Bearer owner'),error=>error.getStatus()===502);assert.equal(calls.length,2);}finally{restore();}
});
test('parent privacy preserves WhatsApp handling and records unmatched human identity as pending without account guesses',async()=>{
  const restore=configure(),calls=[],request=randomUUID(),waRequest=randomUUID();let manualDone=false,waDone=false;
  const store={unifiedAuth:async(action,payload)=>{calls.push({action,payload});if(action==='privacy_status')return {id:request,status:manualDone?'completed':'pending',whatsapp_request_id:waRequest};assert.equal(payload.person_id,'123456789');assert.equal(payload.system_user_id,undefined);assert.equal(payload.account_id,undefined);return {id:request,status:'pending'};}};
  const whatsapp={server:async(action,payload)=>{calls.push({action,payload});return action==='deletion_status'?{status:waDone?'completed':'pending'}:{id:waRequest,status:'pending'};}};
  const signed=()=>{const data=Buffer.from(JSON.stringify({algorithm:'HMAC-SHA256',user_id:'123456789'})).toString('base64url');return createHmac('sha256',secret).update(data).digest('base64url')+'.'+data;};
  const revoked = [];
  const controller=new InstagramUnifiedPrivacyController(store,whatsapp,{revoke:async user=>revoked.push(user)});
  try{
    await assert.rejects(controller.deletion({signed_request:'invalid'}),error=>error.getStatus()===401);assert.equal(calls.length,0);
    assert.deepEqual(revoked, []);
    const result=await controller.deletion({signed_request:signed()});assert.equal(result.confirmation_code,request);assert.equal(calls[0].action,'delete_request');assert.equal(calls[1].action,'privacy_request');assert.equal(calls[1].payload.whatsapp_request_id,waRequest);
    assert.deepEqual(revoked, ['123456789']);
    assert.equal((await controller.status(request)).status,'pending');manualDone=true;assert.equal((await controller.status(request)).status,'pending');waDone=true;assert.equal((await controller.status(request)).status,'completed');
    await controller.deauthorize({signed_request:signed()});
    assert.ok(calls.slice(-2).some(call => call.action === 'revoke'));
    assert.ok(calls.slice(-2).some(call => call.payload.kind === 'deauthorize'));
    assert.deepEqual(revoked, ['123456789', '123456789']);
  }finally{restore();}
});
