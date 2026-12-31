import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {randomBytes,randomUUID} from 'node:crypto';
import {readFile,readdir} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';
const require=createRequire(new URL('../apps/api/package.json',import.meta.url));require('reflect-metadata');
const {Module,HttpException}=require('@nestjs/common'),{NestFactory}=require('@nestjs/core');
const {InstagramContentController}=require('./dist/instagram-content'),{InstagramStore}=require('./dist/instagram-store'),{InstagramProvider}=require('./dist/instagram-provider');
const {instagramScopes,sealInstagramToken}=require('./dist/instagram-rules');
const {publicPhotoUrl,commentReference,verifyCommentReference}=require('./dist/instagram-content-rules');

test('Instagram content URLs and comment references reject unrelated accounts and invalid input',()=>{
  for(const url of ['http://photos.example.net/a.jpg','https://127.0.0.1/a.jpg','https://[::1]/a.jpg','https://name:password@photos.example.net/a.jpg','https://metadata.google.internal/a.jpg','javascript:alert(1)'])assert.throws(()=>publicPhotoUrl(url));
  assert.equal(publicPhotoUrl('https://photos.example.net/a.jpg'),'https://photos.example.net/a.jpg');
  const key=randomBytes(32),reference=commentReference(key,'workspace:connection:authorization','123456','234567');
  assert.equal(verifyCommentReference(key,'workspace:connection:authorization',reference,'123456'),'234567');
  assert.throws(()=>verifyCommentReference(key,'other:connection:authorization',reference,'123456'));
  assert.throws(()=>verifyCommentReference(key,'workspace:connection:new-authorization',reference,'123456'));
  assert.throws(()=>verifyCommentReference(key,'workspace:connection:authorization',reference,'999999'));
});

test('Instagram content HTTP and database enforce ownership, scopes, confirmation, retry safety and truthful insights',async()=>{
  const db=new PGlite(),previousFetch=globalThis.fetch,previousVersion=process.env.INSTAGRAM_GRAPH_API_VERSION;
  process.env.INSTAGRAM_GRAPH_API_VERSION='v27.0';
  let app;
  try{
    await db.exec(`create role anon;create role authenticated;create role service_role;create schema auth;create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz);
      create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
      grant usage on schema auth to authenticated;grant execute on function auth.uid() to authenticated;`);
    const directory=new URL('../supabase/migrations/',import.meta.url);
    for(const file of (await readdir(directory)).filter(file=>file.endsWith('.sql')).sort())await db.exec(await readFile(new URL(file,directory),'utf8'));
    const users={owner:randomUUID(),member:randomUUID(),viewer:randomUUID(),outsider:randomUUID()};
    for(const id of Object.values(users))await db.query('insert into auth.users(id) values($1)',[id]);
    await db.query("select set_config('request.jwt.claim.sub',$1,false)",[users.owner]);
    const workspace=(await db.query("select public.create_workspace('Content A') id")).rows[0].id;
    await db.query("select set_config('request.jwt.claim.sub',$1,false)",[users.outsider]);
    const other=(await db.query("select public.create_workspace('Content B') id")).rows[0].id;
    for(const role of ['member','viewer'])await db.query('insert into public.workspace_members(workspace_id,user_id,role) values($1,$2,$3)',[workspace,users[role],role]);
    async function sqlRole(role){await db.exec('reset role');await db.query("select set_config('request.jwt.claims',$1,false)",[JSON.stringify({role})]);await db.exec('set role '+role);}
    async function rpc(name,action,payload={}){return (await db.query(`select public.${name}($1,$2::jsonb) value`,[action,JSON.stringify(payload)])).rows[0].value;}
    await sqlRole('authenticated');await assert.rejects(rpc('instagram_content_server','health'),/permission denied/);await assert.rejects(db.query('select * from private.instagram_operations'),/permission denied/);
    await sqlRole('service_role');
    const key=randomBytes(32),authorization_id=randomUUID(),account_id='17841400000000001';
    const conn=await rpc('instagram_server','connect',{workspace,user:users.owner,account_id,display_name:'fixture',provider_user_id:'17841400000000002',authorization_id,expires_at:new Date(Date.now()+86400000).toISOString(),encrypted_token:sealInstagramToken('fixture-token',key,workspace,account_id)});
    const args={workspace,connection:conn.id,user:users.owner,authorization_id};
    await rpc('instagram_content_server','grant_scopes',{...args,scopes:instagramScopes});await rpc('instagram_server','activate',args);
    await assert.rejects(rpc('instagram_content_server','context',{...args,workspace:other,user:users.outsider}),/Connection not found/);
    await assert.rejects(rpc('instagram_content_server','reserve',{...args,user:users.viewer,request:randomUUID(),kind:'reply',fingerprint:'a'.repeat(64)}),/Role does not allow/);
    await assert.rejects(rpc('instagram_content_server','reserve',{...args,user:users.member,request:randomUUID(),kind:'photo',fingerprint:'a'.repeat(64)}),/Role does not allow/);
    const calls=[];let timeoutPublish=false,timeoutReply=false,containerStatus='FINISHED';
    globalThis.fetch=async(url,init={})=>{
      const parsed=new URL(url);if(parsed.hostname!=='graph.instagram.com')return previousFetch(url,init);
      assert.equal(init.headers.Authorization,'Bearer fixture-token');assert.equal(parsed.searchParams.has('access_token'),false);
      const path=parsed.pathname.replace('/v27.0',''),method=init.method||'GET',body=init.body?JSON.parse(init.body):{};calls.push({path,method,body,search:parsed.searchParams});
      if(path===`/${account_id}/media`&&method==='GET')return Response.json({data:[{id:'18000000000000001',caption:'Our post',media_type:'IMAGE',timestamp:new Date().toISOString(),permalink:'https://www.instagram.com/p/fixture/'}],paging:{cursors:{after:'cursor_1'},next:'https://untrusted.invalid/?access_token=must-not-leak'}});
      if(path==='/18000000000000001/comments')return Response.json({data:[{id:'18000000000000002',text:'Hello',hidden:false,timestamp:new Date().toISOString()}]});
      if(path==='/18000000000000002/replies'){if(timeoutReply)throw Error('lost response');return Response.json({id:'18000000000000003'});}
      if(path==='/18000000000000002'&&method==='POST')return Response.json({success:true});
      if(path===`/${account_id}/insights`)return Response.json({data:[{name:'views',total_value:{value:123}},{name:'reach',total_value:{value:0}}]});
      if(path===`/${account_id}/media`&&method==='POST')return Response.json({id:'18000000000000004'});
      if(path==='/18000000000000004')return Response.json({status_code:containerStatus});
      if(path===`/${account_id}/media_publish`){if(timeoutPublish)throw Error('lost publish response');return Response.json({id:'18000000000000005'});}
      throw Error('Unexpected provider endpoint '+path);
    };
    const store={key:()=>key,contentReady:async()=>true,
      access:async(target,auth,level='read')=>{const role=auth?.replace('Bearer ','');if(!role||!users[role])throw new HttpException('Sign in',401);if(role==='outsider'||target!==workspace)throw new HttpException('Not found',404);if(role==='viewer'&&level!=='read'||role==='member'&&level==='owner')throw new HttpException('Denied',403);return {user:{id:users[role]},role};},
      content:async(action,payload)=>{try{return await rpc('instagram_content_server',action,payload);}catch(error){throw new HttpException(error.message,error.code==='42501'?403:400);}},
      server:(action,payload)=>rpc('instagram_server',action,payload)
    };
    class TestModule{}Module({controllers:[InstagramContentController],providers:[{provide:InstagramStore,useValue:store},InstagramProvider]})(TestModule);
    app=await NestFactory.create(TestModule,{logger:false});await app.listen(0,'127.0.0.1');
    const origin=await app.getUrl(),base=`${origin}/v1/instagram/${workspace}/connections/${conn.id}`;
    const get=(path,role='owner')=>fetch(base+path,{headers:role?{Authorization:`Bearer ${role}`}:{}});
    const post=(path,body,role='owner')=>fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${role}`},body:JSON.stringify(body)});
    assert.equal((await get('/media',null)).status,401);assert.equal((await get('/media','outsider')).status,404);
    let response=await get('/media','viewer');assert.equal(response.headers.get('cache-control'),'private, no-store');const media=await response.json();assert.equal(media.next,'cursor_1');assert.ok(!JSON.stringify(media).includes('must-not-leak'));assert.ok(!JSON.stringify(media).includes('fixture-token'));
    const item=media.rows[0],commentsPath=`/media/${item.id}/comments?reference=${encodeURIComponent(item.reference)}`;
    assert.equal((await get(`/media/${item.id}/comments?reference=forged`)).status,400);
    const comments=await (await get(commentsPath)).json(),comment=comments.rows[0];
    const commentPath=`/comments/${comment.id}/actions`,reply={requestId:randomUUID(),kind:'reply',reference:comment.reference,text:'Thank you'};
    assert.equal((await post(commentPath,reply,'viewer')).status,403);
    assert.equal((await (await post(commentPath,reply,'member')).json()).status,'completed');await post(commentPath,reply,'member');assert.equal(calls.filter(call=>call.path.endsWith('/replies')).length,1);
    assert.equal((await post(commentPath,{...reply,text:'Different text'},'member')).status,400);
    timeoutReply=true;const unknownReply={...reply,requestId:randomUUID()};assert.equal((await (await post(commentPath,unknownReply)).json()).status,'unknown');await post(commentPath,unknownReply);assert.equal(calls.filter(call=>call.path.endsWith('/replies')).length,2);
    const hide={requestId:randomUUID(),kind:'visibility',reference:comment.reference,hidden:true};assert.equal((await (await post(commentPath,hide,'member')).json()).status,'completed');assert.deepEqual(calls.at(-1).body,{hide:true});
    const insights=await (await get('/insights?days=7')).json();assert.deepEqual(insights.rows.map(row=>row.value),[123,0,null]);assert.equal(calls.at(-1).search.get('metric_type'),'total_value');assert.equal((await get('/insights?days=999')).status,400);
    const photo={requestId:randomUUID(),imageUrl:'https://photos.example.net/photo.jpg',caption:'A real caption',altText:'A tree'};
    assert.equal((await post('/photos',photo,'member')).status,403);assert.equal((await post('/photos',{...photo,imageUrl:'http://localhost/private'})).status,400);
    let op=await (await post('/photos',photo)).json();assert.equal(op.status,'processing');await post('/photos',photo);assert.equal(calls.filter(call=>call.path.endsWith('/media')&&call.method==='POST').length,1);
    assert.equal((await post(`/operations/${op.id}/publish`,{})).status,400);
    assert.equal((await (await post(`/operations/${op.id}/publish`,{confirm:true})).json()).status,'processing');assert.equal(calls.filter(call=>call.path.endsWith('/media_publish')).length,0);
    op=await (await post(`/operations/${op.id}/check`,{})).json();assert.equal(op.status,'ready');
    const results=await Promise.all([post(`/operations/${op.id}/publish`,{confirm:true}),post(`/operations/${op.id}/publish`,{confirm:true})]);await Promise.all(results.map(result=>result.json()));assert.equal(calls.filter(call=>call.path.endsWith('/media_publish')).length,1);
    op=await (await post(`/operations/${op.id}/publish`,{confirm:true})).json();assert.equal(op.status,'completed');assert.equal(op.provider_id,'18000000000000005');
    const second=await (await post('/photos',{...photo,requestId:randomUUID()})).json();await post(`/operations/${second.id}/check`,{});timeoutPublish=true;
    assert.equal((await (await post(`/operations/${second.id}/publish`,{confirm:true})).json()).status,'unknown');await post(`/operations/${second.id}/publish`,{confirm:true});assert.equal(calls.filter(call=>call.path.endsWith('/media_publish')).length,2);
    const expired=await (await post('/photos',{...photo,requestId:randomUUID()})).json();containerStatus='EXPIRED';assert.equal((await (await post(`/operations/${expired.id}/check`,{})).json()).status,'failed');
    const activity=await (await get('/operations','viewer')).json();assert.equal(activity.rows.length,6);assert.ok(!JSON.stringify(activity).includes('encrypted_token'));assert.ok(!JSON.stringify(activity).includes('fingerprint'));
    await db.exec('reset role');await db.query("update private.instagram_credentials set granted_scopes='{}' where connection_id=$1",[conn.id]);await sqlRole('service_role');
    const before=calls.length;assert.equal((await get('/insights')).status,403);assert.equal((await post('/photos',{...photo,requestId:randomUUID()})).status,403);assert.equal(calls.length,before);
    await rpc('instagram_server','revoke',{user_id:'17841400000000002'});assert.equal((await get('/media')).status,400);
  }finally{if(app)await app.close();await db.close();globalThis.fetch=previousFetch;if(previousVersion===undefined)delete process.env.INSTAGRAM_GRAPH_API_VERSION;else process.env.INSTAGRAM_GRAPH_API_VERSION=previousVersion;}
});
