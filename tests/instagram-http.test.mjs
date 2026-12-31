import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {createHmac,randomBytes,randomUUID} from 'node:crypto';
const require=createRequire(new URL('../apps/api/package.json',import.meta.url));require('reflect-metadata');
const {Module,HttpException,ServiceUnavailableException}=require('@nestjs/common'),{NestFactory}=require('@nestjs/core');
const {InstagramController,InstagramWebhookController}=require('./dist/instagram'),{InstagramStore}=require('./dist/instagram-store'),{InstagramProvider,InstagramFailure}=require('./dist/instagram-provider'),{Database}=require('./dist/database');
const {openInstagramToken,sealInstagramToken}=require('./dist/instagram-rules');

test('Instagram HTTP checks roles, callback signatures, failed persistence, subscription cleanup and uncertain sends',async()=>{
  const previous={};for(const key of ['INSTAGRAM_WEBHOOK_SECRET','INSTAGRAM_WEBHOOK_VERIFY_TOKEN','INSTAGRAM_PUBLIC_API_ORIGIN'])previous[key]=process.env[key];
  Object.assign(process.env,{INSTAGRAM_WEBHOOK_SECRET:'http-test-secret',INSTAGRAM_WEBHOOK_VERIFY_TOKEN:'verify-test-token',INSTAGRAM_PUBLIC_API_ORIGIN:'https://api.example.com'});
  const workspace=randomUUID(),thread=randomUUID(),connection=randomUUID(),key=randomBytes(32);
  let saved,credential,calls=0,exchanges=0,uncertain=false,persistFail=false,subscribeFail=false,cleanups=0,events=0,selfThread=false,selfCalls=0,syncReads=0;
  const attempts=new Set(),messages=new Map();
  const store={ready:async()=>true,contentReady:async()=>true,content:async()=>({saved:true}),key:()=>key,unifiedRoutes:async()=>[],
    routableWebhookAccounts:async ids=>new Set(ids.filter(value=>value==='123456')),
    access:async(target,auth,level='read')=>{
      if(!auth)throw new HttpException('Sign in',401);
      if(target!==workspace||auth==='Bearer outsider')throw new HttpException('Not found',404);
      if(auth==='Bearer viewer'&&level!=='read'||auth==='Bearer member'&&level==='owner')throw new HttpException('Denied',403);
      const client={from(table){const query={select(){return query;},eq(){return query;},order(){return query;},limit(){return Promise.resolve({data:table==='channel_connections'?[{id:connection,display_name:'fixture'}]:selfThread?[{id:'signed-self-message'}]:[],error:null});}};return query;}};
      return {user:{id:'owner'},client,role:'owner'};
    },
    userRpc:async(_client,name,args)=>{
      if(name==='instagram_begin_signup'){attempts.add(args.nonce_hash);return true;}
      if(name==='instagram_consume_signup'){if(!attempts.delete(args.nonce_hash))throw new HttpException('Expired',400);return true;}
      if(name==='instagram_prepare_send'){
        if(messages.has(args.request_id))return {created:false,message:messages.get(args.request_id)};
        const message={id:args.request_id,body:args.content,delivery_status:'sending'};messages.set(args.request_id,message);
        return {created:true,message,connection_id:connection,recipient:'654321'};
      }
      return true;
    },
    server:async(action,payload)=>{
      if(action==='connect'){saved=payload;credential={encrypted_token:payload.encrypted_token,account_id:payload.account_id,authorization_id:payload.authorization_id};return {id:connection,status:'connecting'};}
      if(action==='activate')return {id:connection,status:'connected'};
      if(action==='credential')return credential;
      if(action==='reauthorize'){assert.equal(payload.authorization_id,credential.authorization_id);cleanups++;return {};}
      if(action==='finish_send'){const value={...messages.get(payload.request),delivery_status:payload.status};messages.set(payload.request,value);return value;}
      if(action==='inbound'){if(persistFail)throw new ServiceUnavailableException('Unavailable');events+=payload.events.length;return {};}
      if(action==='delete_request')return {id:connection,status:'pending'};
      return {};
    }
  };
  const provider={authorizationUrl:state=>'https://www.instagram.com/oauth/authorize?state='+state,
    exchange:async()=>{exchanges++;return {token:'private-token',accountId:'123456',providerUserId:'777777',username:'fixture',expiresAt:new Date(Date.now()+86400000).toISOString()};},
    subscribe:async()=>{if(subscribeFail)throw new InstagramFailure(0);},
    send:async()=>{calls++;if(uncertain)throw new InstagramFailure(0,true);return 'mid.out';},
    sendSelf:async()=>{selfCalls++;return 'mid.self.out';},
    recentIncoming:async()=>{syncReads++;return {events:[],conversationCount:0,hasMore:false};}
  };
  class TestModule{}Module({controllers:[InstagramController,InstagramWebhookController],providers:[{provide:InstagramStore,useValue:store},{provide:InstagramProvider,useValue:provider},{provide:Database,useValue:{check:()=>{}}}]})(TestModule);
  const app=await NestFactory.create(TestModule,{logger:false,rawBody:true});app.useBodyParser('json',{limit:'1mb'});await app.listen(0,'127.0.0.1');
  const origin=await app.getUrl(),base=`/v1/instagram/${workspace}`;
  const post=(path,body,role='owner',headers={})=>fetch(origin+path,{method:'POST',headers:{'Content-Type':'application/json',...(role?{Authorization:`Bearer ${role}`} : {}),...headers},body:JSON.stringify(body)});
  try{
    for(const role of ['member','viewer'])assert.equal((await post(base+'/signup',{},role)).status,403);
    assert.equal((await post(base+'/signup',{},null)).status,401);
    const signup=await (await post(base+'/signup',{})).json();assert.equal(new URL(signup.url).searchParams.get('state'),signup.state);
    let response=await post(base+'/connect',{state:signup.state,code:'code'});assert.equal(response.status,201);assert.equal((await response.json()).status,'connected');
    assert.ok(!JSON.stringify(saved).includes('private-token'));assert.equal(openInstagramToken(saved.encrypted_token,key,workspace,'123456'),'private-token');
    assert.equal((await post(base+'/connect',{state:signup.state,code:'code'})).status,400);assert.equal(exchanges,1);
    const raw={object:'instagram',entry:[{id:'123456',messaging:[{sender:{id:'654321'},recipient:{id:'123456'},timestamp:Date.now(),message:{mid:'mid.in',text:'Hello'}}]}]};
    const signature='sha256='+createHmac('sha256',process.env.INSTAGRAM_WEBHOOK_SECRET).update(JSON.stringify(raw)).digest('hex');
    assert.equal((await post('/v1/meta/instagram',raw,null)).status,401);assert.equal(events,0);
    assert.equal((await post('/v1/meta/instagram',raw,null,{'x-hub-signature-256':signature})).status,200);assert.equal(events,1);
    const changed={object:'instagram',entry:[{id:'123456',changes:[{field:'messages',value:raw.entry[0].messaging[0]}]}]};
    const changedSignature='sha256='+createHmac('sha256',process.env.INSTAGRAM_WEBHOOK_SECRET).update(JSON.stringify(changed)).digest('hex');
    assert.equal((await post('/v1/meta/instagram',changed,null,{'x-hub-signature-256':signature})).status,401);assert.equal(events,1);
    assert.equal((await post('/v1/meta/instagram',changed,null,{'x-hub-signature-256':changedSignature})).status,200);assert.equal(events,2);
    persistFail=true;assert.equal((await post('/v1/meta/instagram',raw,null,{'x-hub-signature-256':signature})).status,503);persistFail=false;
    const signedPost=body=>post('/v1/meta/instagram',body,null,{'x-hub-signature-256':'sha256='+createHmac('sha256',process.env.INSTAGRAM_WEBHOOK_SECRET).update(JSON.stringify(body)).digest('hex')});
    const sample={object:'instagram',entry:[{id:'0',changes:[{field:'messages',value:{sender:{id:'12334'},recipient:{id:'23245'},timestamp:'1527459824',message:{mid:'random_mid',text:'random_text'}}}]}]};
    let before=events;assert.equal((await signedPost(sample)).status,200);assert.equal(events,before);
    assert.equal((await post('/v1/meta/instagram',sample,null)).status,401);assert.equal(events,before);
    const stringTime={...raw,entry:[{...raw.entry[0],messaging:[{...raw.entry[0].messaging[0],timestamp:String(Math.floor(Date.now()/1000))}]}]};
    assert.equal((await signedPost(stringTime)).status,200);assert.equal(events,before+1);
    const invalid={...raw,entry:[{...raw.entry[0],messaging:[{...raw.entry[0].messaging[0],timestamp:'not-a-time'}]}]};
    before=events;assert.equal((await signedPost(invalid)).status,400);assert.equal(events,before);
    const mixed={...raw,entry:[...sample.entry,{...raw.entry[0],messaging:[{message:{admin_text:'Administrative notification'}},...raw.entry[0].messaging]}]};
    assert.equal((await signedPost(mixed)).status,200);assert.equal(events,before+1);
    const verify=await fetch(origin+'/v1/meta/instagram?hub.mode=subscribe&hub.verify_token=verify-test-token&hub.challenge=12345');assert.equal(await verify.text(),'12345');
    assert.equal((await fetch(origin+'/v1/meta/instagram?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=12345')).status,403);
    const send={requestId:randomUUID(),body:'Reply'},path=`${base}/conversations/${thread}/messages`;
    assert.equal((await post(path,send,'viewer')).status,403);assert.equal(calls,0);
    assert.equal((await (await post(path,send)).json()).delivery_status,'accepted');await post(path,send);assert.equal(calls,1);
    uncertain=true;send.requestId=randomUUID();assert.equal((await (await post(path,send)).json()).delivery_status,'unknown');await post(path,send);assert.equal(calls,2);
    assert.equal((await post(path,{requestId:randomUUID(),body:'x'.repeat(1001)})).status,400);
    selfThread=true;uncertain=false;send.requestId=randomUUID();assert.equal((await (await post(path,send)).json()).delivery_status,'accepted');await post(path,send);assert.equal(selfCalls,1);assert.equal(calls,2);
    selfThread=false;send.requestId=randomUUID();assert.equal((await (await post(path,{...send,selfTest:true})).json()).delivery_status,'accepted');assert.equal(calls,3);assert.equal(selfCalls,1);
    assert.equal((await post(base+'/sync',{},'viewer')).status,403);assert.equal((await post(base+'/sync',{},null)).status,401);assert.equal(syncReads,0);
    response=await post(base+'/sync',{});assert.equal(response.status,200);const sync=await response.json();assert.equal(sync.accounts[0].conversations,0);assert.equal(sync.accounts[0].problem,null);assert.equal(syncReads,1);assert.equal(calls,3);
    assert.equal((await post(base+'/sync',{})).status,429);assert.equal(syncReads,1);
    subscribeFail=true;const next=await (await post(base+'/signup',{})).json();assert.equal((await post(base+'/connect',{state:next.state,code:'code'})).status,502);assert.equal(cleanups,1);
    assert.equal((await post('/v1/meta/instagram/delete',{signed_request:'invalid'},null)).status,401);
    const payload=Buffer.from(JSON.stringify({algorithm:'HMAC-SHA256',user_id:'777777'})).toString('base64url');
    const signed=createHmac('sha256',process.env.INSTAGRAM_WEBHOOK_SECRET).update(payload).digest('base64url')+'.'+payload;
    response=await post('/v1/meta/instagram/delete',{signed_request:signed},null);assert.equal(response.status,200);assert.equal((await response.json()).confirmation_code,connection);
  }finally{await app.close();for(const [key,value] of Object.entries(previous)){if(value===undefined)delete process.env[key];else process.env[key]=value;}}
});

test('recovery logs distinguish incomplete scans from failures without exposing provider or account data',async()=>{
  const workspace=randomUUID(),connection=randomUUID(),key=randomBytes(32),logs=[];
  const credential={account_id:'123456',authorization_id:randomUUID(),encrypted_token:sealInstagramToken('secret-token',key,workspace,'123456')};
  let fail=false,submissions=0;
  const client={from(){const query={select(){return query;},eq(){return query;},order(){return query;},limit(){return Promise.resolve({data:[{id:connection,display_name:'private-account-name'}],error:null});}};return query;}};
  const store={key:()=>key,ready:async()=>true,unifiedRoutes:async()=>[],access:async()=>({client,user:{id:'owner'}}),server:async action=>{if(action==='credential')return credential;submissions++;}};
  const provider={recentIncoming:async()=>{if(fail)throw new InstagramFailure(1,true,{httpStatus:500,subcode:99,isTransient:true});return {events:[],conversationCount:0,hasMore:true};}};
  const controller=new InstagramController(store,provider,{check:()=>{}});controller.logger={log:value=>logs.push(JSON.parse(value))};
  const partial=await controller.sync(workspace,'Bearer private-session');assert.equal(partial.accounts[0].hasMore,true);assert.equal(partial.accounts[0].problem,null);assert.equal(logs[0].outcome,'incomplete');assert.equal(logs[0].conversations,0);assert.equal(logs[0].hasMore,true);
  fail=true;controller.syncAttempts.clear();const failed=await controller.sync(workspace,'Bearer private-session');assert.ok(failed.accounts[0].problem);assert.equal(logs[1].outcome,'failed');assert.equal(logs[1].httpStatus,500);assert.equal(logs[1].subcode,99);assert.equal(logs[1].isTransient,true);assert.equal(logs[1].conversations,null);assert.equal(logs[1].hasMore,null);assert.equal(submissions,0);
  const output=JSON.stringify(logs);for(const privateValue of [workspace,connection,'123456','private-account-name','secret-token','private-session'])assert.ok(!output.includes(privateValue));
});
