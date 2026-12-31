import {Injectable,ServiceUnavailableException} from '@nestjs/common';
import {createHmac} from 'node:crypto';
import {InstagramFailure} from './instagram-provider';
import {instagramEvents,instagramId,type InstagramEvent} from './instagram-rules';

// The pilot has its own host and token type. Content continues using InstagramProvider.
@Injectable()
export class InstagramUnifiedProvider {
  async graph(path:string,token:string,method='GET',body?:unknown,timeout=20000){
    if(!/^\/[a-zA-Z0-9_/?=&%.,-]+$/.test(path))throw Error('Invalid Instagram path');
    const secret=process.env.META_APP_SECRET||'';
    if(!secret||!instagramId(process.env.META_APP_ID))throw new ServiceUnavailableException('Instagram messaging is not configured.');
    const url=new URL(`https://graph.facebook.com/v27.0${path}`);
    url.searchParams.set('appsecret_proof',createHmac('sha256',secret).update(token).digest('hex'));
    let response:Response;
    try{response=await fetch(url,{method,headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)}),redirect:'error',signal:AbortSignal.timeout(Math.max(1,Math.min(20000,timeout)))});}catch{throw new InstagramFailure(0,true);}
    let data:Record<string,unknown>;
    try{
      if(!response.body)throw Error('Missing response');const reader=response.body.getReader(),parts:Uint8Array[]=[];let bytes=0;
      try{for(;;){const part=await reader.read();if(part.done)break;bytes+=part.value.byteLength;if(bytes>1048576){await reader.cancel();throw Error('Response too large');}parts.push(part.value);}}finally{reader.releaseLock();}
      data=JSON.parse(Buffer.concat(parts).toString('utf8'),(key,value,context?:{source?:string})=>{
        if((key==='id'||key==='user_id')&&typeof value==='number'){
          if(context?.source&&/^\d+$/.test(context.source))return context.source;
          if(Number.isSafeInteger(value))return String(value);throw Error('Unsafe ID');
        }return value;
      });
    }catch{throw new InstagramFailure(0,true,{httpStatus:response.status});}
    if(!data||typeof data!=='object'||Array.isArray(data)||!response.ok||data.error){
      const error=data?.error as {code?:unknown;error_subcode?:unknown;is_transient?:unknown}|undefined;
      throw new InstagramFailure(typeof error?.code==='number'?error.code:response.status,response.status>=500||response.status===429,{httpStatus:response.status,subcode:error?.error_subcode,isTransient:error?.is_transient});
    }
    return data;
  }
  async send(token:string,account:string,recipient:string,text:string){
    if(!instagramId(account)||!instagramId(recipient)||account===recipient)throw new InstagramFailure(0);
    const result=await this.graph(`/${account}/messages`,token,'POST',{recipient:{id:recipient},message:{text}});
    if(typeof result.message_id!=='string'||!result.message_id||result.message_id.length>1000)throw new InstagramFailure(0,true);
    return result.message_id;
  }
  async recentIncoming(token:string,account:string){
    if(!instagramId(account))throw new InstagramFailure(0);
    const events:InstagramEvent[]=[],seen=new Set<string>(),cursors=new Set<string>(),profiles=new Map<string,string>(),conflictingProfiles=new Set<string>();
    const deadline=Date.now()+20000;let cursor='',conversationCount=0,hasMore=false,partial=false;
    const read=async(path:string)=>{
      try{return await this.graph(path,token,'GET',undefined,deadline-Date.now());}
      catch(error){
        // A fetch aborted by this scan's exhausted budget is an incomplete scan.
        // Preserve validated earlier events; genuine HTTP/schema failures and
        // transport failures before the deadline must still fail the operation.
        if(Date.now()>=deadline&&error instanceof InstagramFailure&&error.code===0&&error.uncertain&&error.httpStatus===null){hasMore=true;return null;}
        throw error;
      }
    };
    pages:for(let page=0;page<5;page++){
      if(Date.now()>=deadline){hasMore=true;break;}
      const query=new URLSearchParams({platform:'instagram',fields:'id,updated_time,participants{id,username}',limit:'20'});if(cursor)query.set('after',cursor);
      const list=await read(`/${account}/conversations?${query}`);if(!list)break;
      if(!Array.isArray(list.data))throw new InstagramFailure(0);
      // Meta has returned 21 items for limit=20. Bound local processing instead of rejecting a valid page.
      if(list.data.length>20)partial=true;
      for(const value of list.data.slice(0,20)){
        if(conversationCount>=20||Date.now()>=deadline){hasMore=true;break pages;}
        const thread=value as {id?:unknown;participants?:{data?:{id?:unknown;username?:unknown}[]}};if(typeof thread?.id!=='string'||!thread.id||thread.id.length>2000)throw new InstagramFailure(0);
        if(seen.has(thread.id))continue;seen.add(thread.id);conversationCount++;
        // Optional profile metadata never determines message routing. Only an
        // unambiguous peer in a conversation containing this exact account can
        // supply a label, and missing metadata must not interrupt message sync.
        const participants=thread.participants?.data;
        if(Array.isArray(participants)&&participants.length===2&&participants.every(person=>instagramId(person?.id))&&participants.some(person=>person.id===account)){
          const peer=participants.find(person=>person.id!==account);
          if(peer&&typeof peer.id==='string'&&typeof peer.username==='string'&&/^[A-Za-z0-9._]{1,30}$/.test(peer.username)&&!conflictingProfiles.has(peer.id)){
            if(profiles.has(peer.id)&&profiles.get(peer.id)!==peer.username){profiles.delete(peer.id);conflictingProfiles.add(peer.id);}else profiles.set(peer.id,peer.username);
          }
        }
        const messageQuery=new URLSearchParams({fields:'id,created_time,from,to,message',limit:'20'});
        const messages=await read(`/${encodeURIComponent(thread.id)}/messages?${messageQuery}`);if(!messages)break pages;
        if(!Array.isArray(messages.data))throw new InstagramFailure(0);
        if(messages.data.length>20||Boolean((messages.paging as {next?:unknown}|undefined)?.next))partial=true;
        for(const value of messages.data.slice(0,20)){
          const message=value as {id?:unknown;created_time?:unknown;from?:{id?:unknown};to?:{data?:{id?:unknown}[]};message?:unknown};
          if(!instagramId(message?.from?.id))throw new InstagramFailure(0);
          if(message.from.id===account||!Array.isArray(message.to?.data)||!message.to.data.some(p=>p.id===account))continue;
          const timestamp=typeof message.created_time==='string'?Date.parse(message.created_time):NaN;
          events.push(...instagramEvents({object:'instagram',entry:[{id:account,messaging:[{sender:{id:message.from.id},recipient:{id:account},timestamp,message:{mid:message.id,text:message.message}}]}]}));
        }
      }
      const paging=list.paging as {next?:unknown;cursors?:{after?:unknown}}|undefined;
      hasMore=partial||Boolean(paging?.next);if(!paging?.next)break;
      if(conversationCount>=20)break;
      const next=paging.cursors?.after;if(typeof next!=='string'||!next||next.length>4096||cursors.has(next))throw new InstagramFailure(0);
      cursors.add(next);cursor=next;
    }
    return {events:events.sort((a,b)=>a.timestamp.localeCompare(b.timestamp)),conversationCount,hasMore,profiles:[...profiles].map(([id,username])=>({id,username}))};
  }
}
