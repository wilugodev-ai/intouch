import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const require=createRequire(new URL('../apps/api/package.json',import.meta.url));
const {InstagramProvider,InstagramFailure}=require('./dist/instagram-provider');
const {instagramEvents}=require('./dist/instagram-rules');

test('signed self-message parsing uses the messaging recipient and keeps send receipts separate',()=>{
  const event={sender:{id:'123456'},recipient:{id:'987654'},timestamp:Date.now(),message:{mid:'mid.self',text:'Self test',is_echo:true,is_self:true}};
  const payload=(item)=>({object:'instagram',entry:[{id:'123456',messaging:[item]}]});
  const [parsed]=instagramEvents(payload(event));
  assert.equal(parsed.from,'987654');assert.equal(parsed.account_id,'123456');assert.equal(parsed.id,'self:mid.self');assert.equal(parsed.kind,'instagram_self_test');
  assert.equal(instagramEvents(payload({...event,message:{...event.message,is_deleted:true}}))[0].id,parsed.id);
  assert.throws(()=>instagramEvents(payload({...event,sender:{id:'999999'}})),/self message/);
  assert.throws(()=>instagramEvents(payload({...event,message:{...event.message,is_echo:false}})),/self message/);
  assert.throws(()=>instagramEvents(payload({...event,recipient:{id:'123456'}})),/self message/);
  assert.deepEqual(instagramEvents(payload({...event,message:{...event.message,is_self:false}})),[]);
});

test('recovery reads real incoming messages across empty pages and never follows arbitrary URLs',async()=>{
  const previous=globalThis.fetch,version=process.env.INSTAGRAM_GRAPH_API_VERSION;
  process.env.INSTAGRAM_GRAPH_API_VERSION='v27.0';
  const timestamp=new Date(Date.now()-60000).toISOString(),requests=[];
  globalThis.fetch=async(url,options)=>{
    const u=new URL(url);requests.push({u,options});assert.equal(u.origin,'https://graph.instagram.com');assert.equal(options.method,'GET');assert.equal(options.headers.Authorization,'Bearer fixture');
    if(u.pathname.endsWith('/conversations')){
      if(!u.searchParams.has('after'))return Response.json({data:[],paging:{next:'https://evil.example/token-steal',cursors:{after:'next-cursor'}}});
      assert.equal(u.searchParams.get('after'),'next-cursor');return Response.json({data:[{id:'conversation:one'}]});
    }
    assert.equal(u.pathname,'/v27.0/conversation%3Aone');
    return Response.json({messages:{data:[
      {id:'mid.customer',created_time:timestamp,from:{id:'654321'},to:{data:[{id:'123456'}]},message:'Real incoming'},
      {id:'mid.outbound',created_time:timestamp,from:{id:'123456'},to:{data:[{id:'654321'}]},message:'Outgoing'},
      {id:'mid.other-account',created_time:timestamp,from:{id:'654321'},to:{data:[{id:'999999'}]},message:'Not for this account'},
    ]}});
  };
  try{
    const result=await new InstagramProvider().recentIncoming('fixture','123456');
    assert.equal(result.conversationCount,1);assert.equal(result.events.length,1);assert.equal(result.events[0].body,'Real incoming');assert.equal(result.events[0].timestamp,timestamp);assert.equal(result.events[0].id,'mid.customer');assert.equal(result.events[0].kind,'text');assert.equal(result.hasMore,false);assert.equal(requests.length,3);
  }finally{globalThis.fetch=previous;if(version===undefined)delete process.env.INSTAGRAM_GRAPH_API_VERSION;else process.env.INSTAGRAM_GRAPH_API_VERSION=version;}
});

test('self replies use Meta documented recipient endpoint and do not guess delivery on an empty response',async()=>{
  const previous=globalThis.fetch,version=process.env.INSTAGRAM_GRAPH_API_VERSION;process.env.INSTAGRAM_GRAPH_API_VERSION='v27.0';
  let empty=false;
  globalThis.fetch=async(url,options)=>{assert.equal(new URL(url).pathname,'/v27.0/987654/messages');assert.deepEqual(JSON.parse(options.body),{message:{text:'Reply'}});return Response.json(empty?{}:{id:'mid.accepted'});};
  try{const provider=new InstagramProvider();assert.equal(await provider.sendSelf('fixture','987654','Reply'),'mid.accepted');empty=true;await assert.rejects(provider.sendSelf('fixture','987654','Reply'),error=>error.uncertain===true);}finally{globalThis.fetch=previous;if(version===undefined)delete process.env.INSTAGRAM_GRAPH_API_VERSION;else process.env.INSTAGRAM_GRAPH_API_VERSION=version;}
});

test('recovery marks page and time limits incomplete and does not turn later provider errors into empty results',async()=>{
  const provider=new InstagramProvider(),originalNow=Date.now;let calls=0;
  const emptyPage=()=>({data:[],paging:{next:'https://ignored.example/',cursors:{after:'page-'+calls}}});
  try{
    provider.graph=async()=>{calls++;return emptyPage();};
    let result=await provider.recentIncoming('fixture','123456');assert.equal(calls,5);assert.equal(result.conversationCount,0);assert.equal(result.hasMore,true);
    calls=0;let clock=1_000_000;Date.now=()=>clock;
    provider.graph=async()=>{calls++;clock+=7000;return emptyPage();};
    result=await provider.recentIncoming('fixture','123456');assert.equal(calls,3);assert.equal(result.hasMore,true);assert.equal(result.events.length,0);
    Date.now=originalNow;calls=0;
    provider.graph=async()=>{calls++;if(calls===4)throw new InstagramFailure(1,true,{httpStatus:500,subcode:99,isTransient:true});return emptyPage();};
    await assert.rejects(provider.recentIncoming('fixture','123456'),error=>error.httpStatus===500&&error.code===1&&error.subcode===99&&error.isTransient===true);assert.equal(calls,4);
    provider.graph=async()=>({data:[]});result=await provider.recentIncoming('fixture','123456');assert.equal(result.hasMore,false);assert.equal(result.conversationCount,0);
  }finally{Date.now=originalNow;}
});

test('provider failures retain only bounded numeric status/code/subcode and boolean transient metadata',async()=>{
  const previous=globalThis.fetch,version=process.env.INSTAGRAM_GRAPH_API_VERSION;process.env.INSTAGRAM_GRAPH_API_VERSION='v27.0';
  try{
    globalThis.fetch=async()=>Response.json({error:{code:1,error_subcode:99,is_transient:true,message:'secret provider response',fbtrace_id:'do-not-retain',error_data:{url:'https://example.invalid/token'}}},{status:500});
    await assert.rejects(new InstagramProvider().graph('/123456/conversations','fixture'),error=>{
      assert.equal(error.httpStatus,500);assert.equal(error.code,1);assert.equal(error.subcode,99);assert.equal(error.isTransient,true);assert.equal(error.uncertain,true);
      assert.ok(!JSON.stringify(error).includes('secret'));assert.equal(error.fbtrace_id,undefined);assert.equal(error.error_data,undefined);return true;
    });
    globalThis.fetch=async()=>new Response('provider HTML containing secret',{status:502});
    await assert.rejects(new InstagramProvider().graph('/123456/conversations','fixture'),error=>error.httpStatus===502&&error.code===0&&error.subcode===null&&error.isTransient===null&&error.uncertain===true);
    globalThis.fetch=async()=>Response.json({error:{code:'not-a-number',error_subcode:2**40,is_transient:'true'}},{status:400});
    await assert.rejects(new InstagramProvider().graph('/123456/conversations','fixture'),error=>error.httpStatus===400&&error.code===400&&error.subcode===null&&error.isTransient===null);
    for(const value of [-1,NaN,Infinity,2**40,'190']){const error=new InstagramFailure(value,false,{httpStatus:value,subcode:value,isTransient:value});assert.equal(error.code,0);assert.equal(error.httpStatus,null);assert.equal(error.subcode,null);assert.equal(error.isTransient,null);}
  }finally{globalThis.fetch=previous;if(version===undefined)delete process.env.INSTAGRAM_GRAPH_API_VERSION;else process.env.INSTAGRAM_GRAPH_API_VERSION=version;}
});
