import {HttpException,Injectable,Logger,ServiceUnavailableException} from '@nestjs/common';
import {instagramEvents,instagramId,instagramScopes,type InstagramEvent} from './instagram-rules';

function errorNumber(value:unknown,max=2147483647){return typeof value==='number'&&Number.isSafeInteger(value)&&value>=0&&value<=max?value:null;}
type FailureDetails={httpStatus?:unknown;subcode?:unknown;isTransient?:unknown};
export class InstagramFailure extends Error {
  readonly httpStatus:number|null;
  readonly subcode:number|null;
  readonly isTransient:boolean|null;
  constructor(public readonly code:number,public readonly uncertain=false,details:FailureDetails={}){
    super('Instagram could not complete this request.');
    this.code=errorNumber(code)??0;
    const status=errorNumber(details.httpStatus,599);this.httpStatus=status!==null&&status>=100?status:null;
    this.subcode=errorNumber(details.subcode);
    this.isTransient=typeof details.isTransient==='boolean'?details.isTransient:null;
  }
}
function first(data:Record<string,unknown>):Record<string,unknown>{
  return Array.isArray(data.data)?data.data[0] as Record<string,unknown>:data;
}
@Injectable()
export class InstagramProvider {
  private readonly logger=new Logger(InstagramProvider.name);
  private get version(){const value=process.env.INSTAGRAM_GRAPH_API_VERSION||'';if(!/^v\d{2,3}\.\d+$/.test(value))throw new ServiceUnavailableException('Instagram is not configured.');return value;}
  authorizationUrl(state:string){
    const url=new URL('https://www.instagram.com/oauth/authorize');
    // Let Instagram reuse its signed-in session; forced login can lose the OAuth continuation after 2FA.
    url.search=new URLSearchParams({client_id:process.env.INSTAGRAM_APP_ID||'',redirect_uri:process.env.INSTAGRAM_REDIRECT_URI||'',response_type:'code',scope:instagramScopes.join(','),state,force_reauth:'false',enable_fb_login:'false'}).toString();
    return url.toString();
  }
  private async request(url:URL,init:RequestInit={}){
    // OAuth requests contain credentials. Never include URLs, responses, or causes in logs/errors.
    let response:Response;
    try{response=await fetch(url,{...init,redirect:'error',signal:AbortSignal.timeout(20000)});}catch{throw new InstagramFailure(0,true);}
    let data:Record<string,unknown>;
    try{
      // Meta can encode IDs as JSON numbers beyond Number.MAX_SAFE_INTEGER. Node 24 exposes
      // the original JSON primitive through the reviver context, before precision is lost.
      data=JSON.parse(await response.text(),(key,value,context?:{source?:string})=>{
        if((key==='id'||key==='user_id')&&typeof value==='number'){
          if(context?.source&&/^\d+$/.test(context.source))return context.source;
          if(Number.isSafeInteger(value))return String(value);
          throw new Error('Unsafe numeric Instagram ID');
        }
        return value;
      });
    }catch{throw new InstagramFailure(0,true,{httpStatus:response.status});}
    if(!data||!response.ok||data.error||data.error_type){
      const error=data?.error as {code?:unknown;error_subcode?:unknown;is_transient?:unknown}|undefined;
      throw new InstagramFailure(errorNumber(error?.code)??response.status,response.status>=500||response.status===429,{httpStatus:response.status,subcode:error?.error_subcode,isTransient:error?.is_transient});
    }
    return data;
  }
  async graph(path:string,token:string,method='GET',body?:unknown){
    if(!/^\/[a-zA-Z0-9_/?=&%.,-]+$/.test(path))throw Error('Invalid Instagram path');
    return this.request(new URL(`https://graph.instagram.com/${this.version}${path}`),{method,headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});
  }
  async exchange(code:string){
    const form=new URLSearchParams({client_id:process.env.INSTAGRAM_APP_ID||'',client_secret:process.env.INSTAGRAM_APP_SECRET||'',grant_type:'authorization_code',redirect_uri:process.env.INSTAGRAM_REDIRECT_URI||'',code});
    const short=first(await this.request(new URL('https://api.instagram.com/oauth/access_token'),{method:'POST',body:form}));
    const permissions=typeof short?.permissions==='string'?short.permissions.split(',').map(value=>value.trim()):short?.permissions;
    if(typeof short?.access_token!=='string'||!instagramId(String(short.user_id))||!Array.isArray(permissions)||!instagramScopes.every(scope=>permissions.includes(scope)))throw new HttpException('Instagram did not grant the required account, messaging, comments, publishing and insights permissions.',403);
    const url=new URL('https://graph.instagram.com/access_token');
    url.search=new URLSearchParams({grant_type:'ig_exchange_token',client_secret:process.env.INSTAGRAM_APP_SECRET||'',access_token:short.access_token}).toString();
    const long=await this.request(url);
    if(typeof long.access_token!=='string'||typeof long.expires_in!=='number'||!Number.isSafeInteger(long.expires_in)||long.expires_in<=0||long.expires_in>7776000)throw new InstagramFailure(0);
    const profile=first(await this.graph('/me?fields=id,user_id,username,account_type',long.access_token));
    const checks={accountIdValid:instagramId(profile?.user_id),profileIdValid:instagramId(profile?.id),authorizationIdMatches:profile?.id===short.user_id,usernamePresent:typeof profile?.username==='string'&&profile.username.length>0};
    const accountType=typeof profile?.account_type==='string'?profile.account_type.toUpperCase():'';
    const professional=['BUSINESS','MEDIA_CREATOR'].includes(accountType);
    if(!Object.values(checks).every(Boolean)||!professional){
      // Only validation flags and a fixed enum enter logs: never IDs, usernames, tokens or raw responses.
      this.logger.warn(JSON.stringify({event:'instagram_profile_validation_failed',...checks,accountType:['BUSINESS','MEDIA_CREATOR','PERSONAL'].includes(accountType)?accountType:'UNKNOWN'}));
      if(!Object.values(checks).every(Boolean))throw new HttpException('Instagram returned inconsistent account details. Please reconnect; if this continues, contact Touchlumo support.',502);
      if(accountType==='PERSONAL')throw new HttpException('Choose an Instagram professional account that you manage.',403);
      throw new HttpException('Instagram did not confirm this account type. Please reconnect; if this continues, contact Touchlumo support.',502);
    }
    return {token:long.access_token,accountId:String(profile.user_id),providerUserId:String(short.user_id),username:String(profile.username),scopes:instagramScopes,expiresAt:new Date(Date.now()+long.expires_in*1000).toISOString()};
  }
  async subscribe(token:string,account:string){const result=await this.graph(`/${account}/subscribed_apps?subscribed_fields=messages`,token,'POST');if(result.success!==true)throw new InstagramFailure(0);}
  async send(token:string,account:string,recipient:string,text:string){
    const result=await this.graph(`/${account}/messages`,token,'POST',{recipient:{id:recipient},message:{text}});
    if(typeof result.message_id!=='string'||!result.message_id)throw new InstagramFailure(0,true);
    return result.message_id;
  }
  async sendSelf(token:string,recipient:string,text:string){
    if(!instagramId(recipient))throw new InstagramFailure(0);
    const result=await this.graph(`/${recipient}/messages`,token,'POST',{message:{text}});
    const messageId=result.id??result.message_id;
    if(typeof messageId!=='string'||!messageId)throw new InstagramFailure(0,true);
    return messageId;
  }
  async recentIncoming(token:string,account:string){
    if(!instagramId(account))throw new InstagramFailure(0);
    const events:InstagramEvent[]=[],seen=new Set<string>(),cursors=new Set<string>();
    let cursor='',conversationCount=0,hasMore=false;const deadline=Date.now()+20000;
    // Bounded user-triggered recovery. Never follow a provider-supplied URL with a token.
    pages:for(let page=0;page<5;page++){
      if(Date.now()>deadline){hasMore=true;break;}
      const query=new URLSearchParams({platform:'instagram',fields:'id,updated_time',limit:'20'});
      if(cursor)query.set('after',cursor);
      const list=await this.graph(`/${account}/conversations?${query}`,token);
      if(!Array.isArray(list.data))throw new InstagramFailure(0);
      for(const value of list.data){
        if(conversationCount>=20||Date.now()>deadline){hasMore=true;break pages;}
        if(!value||typeof value!=='object')throw new InstagramFailure(0);
        const thread=value as Record<string,unknown>;
        if(typeof thread.id!=='string'||!thread.id||thread.id.length>2000)throw new InstagramFailure(0);
        if(seen.has(thread.id))continue;seen.add(thread.id);conversationCount++;
        // Meta only exposes details for a conversation's latest 20 messages.
        const messageQuery=new URLSearchParams({fields:'messages.limit(20){id,created_time,from,to,message}'});
        const detail=await this.graph(`/${encodeURIComponent(thread.id)}?${messageQuery}`,token);
        const messages=detail.messages as {data?:unknown[]}|undefined;
        if(!Array.isArray(messages?.data))throw new InstagramFailure(0);
        for(const item of messages.data){
          const message=item as {id?:unknown;created_time?:unknown;from?:{id?:unknown};to?:{data?:{id?:unknown}[]};message?:unknown};
          if(!message||!instagramId(message.from?.id))throw new InstagramFailure(0);
          // Only genuine incoming customer messages; never reconstruct a self test or
          // infer an incoming message from an outbound item or a username.
          if(message.from.id===account)continue;
          if(!message.to?.data?.some(p=>p.id===account))continue;
          const timestamp=typeof message.created_time==='string'?Date.parse(message.created_time):NaN;
          const parsed=instagramEvents({object:'instagram',entry:[{id:account,messaging:[{sender:{id:message.from.id},recipient:{id:account},timestamp,message:{mid:message.id,text:message.message}}]}]});
          events.push(...parsed);
        }
      }
      const paging=list.paging as {next?:unknown;cursors?:{after?:unknown}}|undefined;
      hasMore=Boolean(paging?.next);if(!hasMore)break;
      const next=paging?.cursors?.after;
      if(typeof next!=='string'||!next||next.length>4096||cursors.has(next))throw new InstagramFailure(0);
      cursors.add(next);cursor=next;
    }
    return {events:events.sort((a,b)=>a.timestamp.localeCompare(b.timestamp)),conversationCount,hasMore};
  }
}
