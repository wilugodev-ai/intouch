import {BadRequestException,Body,Controller,Get,Header,Headers,HttpCode,HttpException,Injectable,Param,Post,ServiceUnavailableException} from '@nestjs/common';
import {randomBytes,randomUUID,createHmac} from 'node:crypto';
import {InstagramStore} from './instagram-store';
import {InstagramFailure} from './instagram-provider';
import {InstagramUnifiedProvider} from './instagram-unified-provider';
import {WhatsAppStore} from './whatsapp-store';
import {FacebookStore} from './facebook-store';
import {instagramId,stateHash,signedMetaRequest,sealInstagramUnifiedToken,sealInstagramUnifiedPendingToken,openInstagramUnifiedPendingToken} from './instagram-rules';

const PARENT='3298543490345785',CONFIG='1848538686298754',SCOPES=['instagram_basic','instagram_manage_messages'];
type Account={id:string;username:string};
type Grant={token:string;parent_app_id:string;config_id:string;system_user_id:string;client_business_id:string;expires_at:string;scopes:string[];accounts:Account[]};
function required(value:unknown,max:number){if(typeof value!=='string'||!value||value.length>max)throw new BadRequestException('Start the Instagram connection again.');return value;}
function selectionId(value:unknown){const id=required(value,36);if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))throw new BadRequestException('Start the Instagram connection again.');return id;}

@Injectable()
export class InstagramUnifiedAuthProvider {
  configured(){
    try{const uri=new URL(process.env.INSTAGRAM_UNIFIED_REDIRECT_URI||'');return process.env.META_APP_ID===PARENT&&process.env.INSTAGRAM_UNIFIED_CONFIG_ID===CONFIG&&Boolean(process.env.META_APP_SECRET)&&uri.origin===process.env.WEB_ORIGIN&&uri.protocol==='https:'&&uri.pathname==='/instagram/messaging/callback'&&!uri.search&&!uri.hash;}catch{return false;}
  }
  private configuration(){if(!this.configured())throw new ServiceUnavailableException('Instagram messaging connections are not available yet.');return {parent:PARENT,config:CONFIG,redirect:process.env.INSTAGRAM_UNIFIED_REDIRECT_URI!,secret:process.env.META_APP_SECRET!};}
  authorizationUrl(state:string){
    const config=this.configuration(),url=new URL('https://www.facebook.com/v27.0/dialog/oauth');
    url.search=new URLSearchParams({client_id:config.parent,config_id:config.config,redirect_uri:config.redirect,response_type:'code',display:'popup',prompt:'login',state}).toString();return url.toString();
  }
  private async read(path:string,params:Record<string,string>,token:string,deadline:number){
    const config=this.configuration();if(Date.now()>=deadline)throw new InstagramFailure(0,true);
    const url=new URL('/v27.0/'+path,'https://graph.facebook.com');for(const [key,value] of Object.entries(params))url.searchParams.set(key,value);
    url.searchParams.set('appsecret_proof',createHmac('sha256',config.secret).update(token).digest('hex'));
    let response:Response;try{response=await fetch(url,{headers:{Authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(Math.max(1,Math.min(15000,deadline-Date.now())))});}catch{throw new InstagramFailure(0,true);}
    let data:Record<string,unknown>;
    try{
      if(!response.body)throw Error('Empty response');const reader=response.body.getReader(),chunks:Uint8Array[]=[];let bytes=0;
      try{for(;;){const part=await reader.read();if(part.done)break;bytes+=part.value.byteLength;if(bytes>1048576){await reader.cancel();throw Error('Response too large');}chunks.push(part.value);}}finally{reader.releaseLock();}
      data=JSON.parse(Buffer.concat(chunks).toString('utf8'),(key,value,context?:{source?:string})=>{
        if(['id','user_id','app_id','client_business_id'].includes(key)&&typeof value==='number'){if(context?.source&&/^\d+$/.test(context.source))return context.source;if(Number.isSafeInteger(value))return String(value);throw Error('Unsafe ID');}return value;
      });
    }catch{throw new InstagramFailure(0,true,{httpStatus:response.status});}
    if(!data||typeof data!=='object'||Array.isArray(data)||!response.ok||data.error){const error=data?.error as {code?:unknown;error_subcode?:unknown;is_transient?:unknown}|undefined;throw new InstagramFailure(typeof error?.code==='number'?error.code:response.status,response.status>=500||response.status===429,{httpStatus:response.status,subcode:error?.error_subcode,isTransient:error?.is_transient});}
    return data;
  }
  async accounts(token:string,deadline=Date.now()+30000):Promise<Account[]>{
    const accounts:Account[]=[],seen=new Set<string>(),cursors=new Set<string>();let cursor='';
    for(let page=0;page<3;page++){
      const data=await this.read('me/assigned_instagram_accounts',{fields:'id,username',limit:'100',...(cursor?{after:cursor}:{})},token,deadline);
      if(!Array.isArray(data.data)||data.data.length>100)throw new InstagramFailure(0);
      for(const value of data.data){const row=value as Partial<Account>;if(!instagramId(row?.id)||typeof row.username!=='string'||!/^\w[\w.]{0,29}$/.test(row.username))throw new InstagramFailure(0);if(!seen.has(row.id)){seen.add(row.id);accounts.push({id:row.id,username:row.username});}if(accounts.length>100)throw new BadRequestException('Choose fewer Instagram accounts in Meta and try again.');}
      const paging=data.paging as {next?:unknown;cursors?:{after?:unknown}}|undefined;if(!paging?.next){if(!accounts.length)throw new BadRequestException('Meta did not share a professional Instagram account. Choose an account you manage and try again.');return accounts;}
      const next=paging.cursors?.after;if(typeof next!=='string'||!next||next.length>4096||cursors.has(next))throw new InstagramFailure(0);cursors.add(next);cursor=next;
    }
    throw new BadRequestException('Choose fewer Instagram accounts in Meta and try again.');
  }
  async exchange(code:string):Promise<Grant>{
    const config=this.configuration(),deadline=Date.now()+45000,appToken=config.parent+'|'+config.secret;
    const exchanged=await this.read('oauth/access_token',{client_id:config.parent,client_secret:config.secret,redirect_uri:config.redirect,code},appToken,deadline);
    const token=exchanged.access_token;if(typeof token!=='string'||token.length<20||token.length>20000||/\s/.test(token))throw new InstagramFailure(0);
    const debug=await this.read('debug_token',{input_token:token},appToken,deadline),metadata=debug.data as {app_id?:unknown;type?:unknown;user_id?:unknown;is_valid?:unknown;expires_at?:unknown;scopes?:unknown}|undefined;
    const scopes=metadata?.scopes,expiry=metadata?.expires_at;
    if(metadata?.is_valid!==true||metadata.type!=='SYSTEM_USER'||metadata.app_id!==config.parent||!instagramId(metadata.user_id)||!Array.isArray(scopes)||scopes.length>100||scopes.some(scope=>typeof scope!=='string'||!['public_profile',...SCOPES].includes(scope))||!SCOPES.every(scope=>scopes.includes(scope))||typeof expiry!=='number'||!Number.isSafeInteger(expiry)||expiry*1000<=Date.now()+60000||expiry*1000>Date.now()+61*86400000)throw new BadRequestException('Meta did not grant the required Instagram messaging access. Review the permissions and reconnect.');
    const business=await this.read('me',{fields:'client_business_id'},token,deadline);if(!instagramId(business.client_business_id))throw new InstagramFailure(0);
    return {token,parent_app_id:config.parent,config_id:config.config,system_user_id:metadata.user_id,client_business_id:business.client_business_id,expires_at:new Date(expiry*1000).toISOString(),scopes:[...new Set(scopes)] as string[],accounts:await this.accounts(token,deadline)};
  }
}

@Controller('v1/instagram/:workspace/unified')
export class InstagramUnifiedAuthController {
  constructor(private readonly store:InstagramStore,private readonly provider:InstagramUnifiedAuthProvider,private readonly messaging:InstagramUnifiedProvider){}
  private async ready(){if(!this.provider.configured()||!await this.store.unifiedAuthReady())throw new ServiceUnavailableException('Instagram messaging connections are not available yet.');}
  @Post('signup') @Header('Cache-Control','private, no-store')
  async begin(@Param('workspace') workspace:string,@Headers('authorization') auth?:string){
    const {client}=await this.store.access(workspace,auth,'owner');await this.ready();const state=randomBytes(32).toString('hex');
    await this.store.userRpc(client,'instagram_unified_begin_signup',{target:workspace,nonce_hash:stateHash(state)});return {state,url:this.provider.authorizationUrl(state),expiresIn:600};
  }
  @Post('connect') @Header('Cache-Control','private, no-store')
  async connect(@Param('workspace') workspace:string,@Body() body:Record<string,unknown>,@Headers('authorization') auth?:string){
    const {client,user}=await this.store.access(workspace,auth,'owner');await this.ready();const state=required(body?.state,64),code=required(body?.code,10000);if(!/^[a-f0-9]{64}$/.test(state)||/\s/.test(code))throw new BadRequestException('Start the Instagram connection again.');
    await this.store.userRpc(client,'instagram_unified_consume_signup',{target:workspace,nonce_hash:stateHash(state)});
    try{
      const grant=await this.provider.exchange(code),selection=randomUUID();await this.store.access(workspace,auth,'owner');
      const {token,...metadata}=grant;const prepared=await this.store.unifiedAuth('prepare',{workspace,user:user.id,state_hash:stateHash(state),selection_id:selection,...metadata,token_type:'SYSTEM_USER',encrypted_token:sealInstagramUnifiedPendingToken(token,this.store.key(),workspace,selection,grant.parent_app_id)});
      const expiresIn=Math.min(600,Math.floor((Date.parse(prepared?.selection_expires_at)-Date.now())/1000));if(!Number.isFinite(expiresIn)||expiresIn<=0)throw new BadRequestException('This connection attempt expired. Start again.');
      return {selectionId:selection,accounts:grant.accounts,expiresIn};
    }catch(error){if(error instanceof InstagramFailure)throw new HttpException('Meta could not authorize Instagram messaging. Check the account and permissions, then try again.',502);throw error;}
  }
  @Post('select') @Header('Cache-Control','private, no-store')
  async select(@Param('workspace') workspace:string,@Body() body:Record<string,unknown>,@Headers('authorization') auth?:string){
    const {user}=await this.store.access(workspace,auth,'owner');await this.ready();const selection=selectionId(body?.selectionId),account=required(body?.accountId,40);if(!instagramId(account))throw new BadRequestException('Choose an Instagram account from the list.');
    const grant=await this.store.unifiedAuth('selection',{workspace,user:user.id,selection});if(!grant||!Array.isArray(grant.accounts)||!grant.accounts.some((row:Account)=>row.id===account))throw new BadRequestException('This connection attempt expired. Start again.');
    const token=openInstagramUnifiedPendingToken(grant.encrypted_token,this.store.key(),workspace,selection,grant.parent_app_id),authorization=randomUUID();let connection:{id:string}|undefined;
    try{
      if(!(await this.provider.accounts(token)).some(row=>row.id===account))throw new BadRequestException('Meta no longer shares this Instagram account. Start again.');
      await this.store.access(workspace,auth,'owner');const bound=await this.store.unifiedAuth('bind',{workspace,user:user.id,selection,account_id:account,authorization_id:authorization,encrypted_token:sealInstagramUnifiedToken(token,this.store.key(),workspace,account,grant.parent_app_id)});
      if(!bound)throw new BadRequestException('This connection attempt expired. Start again.');connection={id:selectionId(bound.id)};
      const subscribed=await this.messaging.graph(`/${account}/subscribed_apps`,token,'POST',{subscribed_fields:'messages'});if(subscribed.success!==true)throw new InstagramFailure(0);
      await this.store.access(workspace,auth,'owner');return await this.store.unifiedAuth('activate',{workspace,user:user.id,connection:connection.id,authorization_id:authorization});
    }catch(error){if(connection)await this.store.unified('reauthorize',{workspace,connection:connection.id,authorization_id:authorization});if(error instanceof InstagramFailure)throw new HttpException('Meta could not enable Instagram messages. Reconnect the account and try again.',502);throw error;}
  }
}

// Parent callbacks carry a person's app-scoped ID. A Business Integration System
// User is a different identity; unmatched Instagram requests require verified review.
@Controller('v1/meta/instagram-unified')
export class InstagramUnifiedPrivacyController {
  constructor(private readonly store:InstagramStore,private readonly whatsapp:WhatsAppStore,private readonly facebook:FacebookStore){}
  private subject(body:{signed_request?:unknown}){try{if(process.env.META_APP_ID!==PARENT)throw Error('Wrong app');return signedMetaRequest(body?.signed_request,process.env.META_APP_SECRET||'').user_id;}catch{throw new HttpException('Invalid Meta request',401);}}
  @Post('deauthorize') @HttpCode(200)
  async deauthorize(@Body() body:{signed_request?:unknown}){
    const person=this.subject(body);
    const [request] = await Promise.all([
      this.store.unifiedAuth('privacy_request', {parent_app_id: PARENT, person_id: person, kind: 'deauthorize'}),
      this.whatsapp.server('revoke', {user_id: person}),
      this.facebook.revoke(person),
    ]);
    return {received:true,instagram_review_status:'pending',confirmation_code:request.id};
  }
  @Post('delete') @HttpCode(200)
  async deletion(@Body() body:{signed_request?:unknown}){
    const person=this.subject(body),origin=process.env.META_PUBLIC_API_ORIGIN||'';if(!/^https:\/\/[a-z0-9.-]+$/.test(origin))throw new ServiceUnavailableException('Deletion status is not available yet.');
    const [request] = await Promise.all([
      this.whatsapp.server('delete_request', {user_id: person}).then(whatsapp =>
        this.store.unifiedAuth('privacy_request', {
          parent_app_id: PARENT, person_id: person, kind: 'delete', whatsapp_request_id: whatsapp.id,
        })),
      this.facebook.revoke(person),
    ]);
    return {url:`${origin}/v1/meta/instagram-unified/privacy/${request.id}`,confirmation_code:request.id};
  }
  @Get('privacy/:request') @Header('Cache-Control','no-store')
  async status(@Param('request') request:string){
    const result=await this.store.unifiedAuth('privacy_status',{id:selectionId(request)});if(!result)throw new HttpException('Request not found',404);
    const whatsapp=result.whatsapp_request_id?await this.whatsapp.server('deletion_status',{id:result.whatsapp_request_id}):null;
    const completed=result.status==='completed'&&(!result.whatsapp_request_id||whatsapp?.status==='completed');
    return {confirmation_code:result.id,status:completed?'completed':'pending',message:completed?'Your request has been processed.':'Your request was received. Instagram account verification and data removal remain pending review. Follow the instructions and include this confirmation code.',instructions_url:'https://touchlumo.com/data-deletion',sign_in_url:'https://touchlumo.com/',support_email:'ablestdigitalsolutions@gmail.com'};
  }
}
