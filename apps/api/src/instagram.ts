import {BadRequestException,Body,Controller,Delete,Get,Header,Headers,HttpCode,HttpException,Logger,Optional,Param,Post,Query,Req,ServiceUnavailableException} from '@nestjs/common';
import {randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {InstagramStore,type InstagramUnifiedRoute} from './instagram-store';
import {InstagramProvider,InstagramFailure} from './instagram-provider';
import {InstagramUnifiedProvider} from './instagram-unified-provider';
import {InstagramUnifiedAuthProvider} from './instagram-unified-auth';
import {Database} from './database';
import {linkedContacts,requireContact} from './records';
import {validId} from './attachment-rules';
import {openInstagramToken,openInstagramUnifiedToken,sealInstagramToken,signedMetaRequest,stateHash,validWebhook,instagramEvents,instagramWebhookStats,instagramWebhookAccountIds,InstagramEventError} from './instagram-rules';
function page(value:unknown){if(value===undefined)return 0;if(typeof value!=='string'||!/^\d{1,6}$/.test(value))throw new BadRequestException('Invalid page');return Number(value);}
function text(value:unknown,max:number){if(typeof value!=='string'||!value.trim()||value.length>max)throw new BadRequestException('Check the required fields');return value.trim();}
function id(value:string){if(!validId(value))throw new BadRequestException('Invalid record');return value;}
@Controller('v1/instagram/:workspace')
export class InstagramController {
  private readonly syncAttempts=new Map<string,number>();
  private readonly logger=new Logger(InstagramController.name);
  constructor(private readonly store:InstagramStore,private readonly provider:InstagramProvider,private readonly db:Database,@Optional() private readonly unified?:InstagramUnifiedProvider,@Optional() private readonly unifiedAuth?:InstagramUnifiedAuthProvider){}
  private async routes(workspace:string,user:string){return new Map((await this.store.unifiedRoutes(workspace,user)).map(row=>[row.connection_id,row]));}
  private canMessage(connection:{id:string;status:string},routes:Map<string,InstagramUnifiedRoute>){const route=routes.get(connection.id);return route?this.store.unifiedUsable(route):connection.status==='connected';}
  @Get('configuration') @Header('Cache-Control','private, no-store')
  async configuration(@Param('workspace') workspace:string,@Headers('authorization') auth?:string){
    const {client,user,role}=await this.store.access(workspace,auth);const {data,error}=await client.from('channel_connections').select('*').eq('workspace_id',workspace).eq('channel','Instagram').order('created_at').limit(100);this.db.check(error);
    const routes=await this.routes(workspace,user.id);
    const authReady=await this.store.unifiedAuthReady(),messagingEnabled=Boolean(this.unifiedAuth?.configured()&&authReady);
    const contentConnections=authReady?await this.store.unifiedAuth('content_connections',{workspace,user:user.id}):[];
    if(!Array.isArray(contentConnections))throw new ServiceUnavailableException('Instagram connections are temporarily unavailable.');const contentIds=new Set(contentConnections.filter(row=>row.connected===true).map(row=>row.connection_id));
    const schema=await client.from('conversations').select('external_participant').limit(0);const schemaReady=!schema.error;const enabled=schemaReady&&await this.store.ready();return {enabled,schemaReady,messagingEnabled,contentEnabled:enabled&&await this.store.contentReady(),role,connections:(data||[]).map(connection=>({...connection,messagingStatus:routes.has(connection.id)?this.canMessage(connection,routes)?'connected':routes.get(connection.id)!.status:'disconnected',contentConnected:contentIds.has(connection.id)}))};
  }
  @Post('signup')
  async begin(@Param('workspace') workspace:string,@Headers('authorization') auth?:string){
    const {client}=await this.store.access(workspace,auth,'owner');if(!await this.store.ready()||!await this.store.contentReady())throw new ServiceUnavailableException('Instagram connections are not available yet.');
    const state=randomBytes(32).toString('hex');await this.store.userRpc(client,'instagram_begin_signup',{target:workspace,nonce_hash:stateHash(state)});return {state,url:this.provider.authorizationUrl(state),expiresIn:600};
  }
  @Post('connect')
  async connect(@Param('workspace') workspace:string,@Body() body:Record<string,unknown>,@Headers('authorization') auth?:string){
    const {client,user}=await this.store.access(workspace,auth,'owner');if(!await this.store.ready())throw new ServiceUnavailableException('Instagram connections are not available yet.');
    const state=text(body?.state,64),code=text(body?.code,10000);
    if(!/^[0-9a-f]{64}$/.test(state))throw new BadRequestException('Invalid connection attempt.');
    await this.store.userRpc(client,'instagram_consume_signup',{target:workspace,nonce_hash:stateHash(state)});
    try{
      const account=await this.provider.exchange(code),authorizationId=randomUUID();
      await this.store.access(workspace,auth,'owner');
      const connection=await this.store.server('connect',{workspace,user:user.id,account_id:account.accountId,display_name:account.username,provider_user_id:account.providerUserId,expires_at:account.expiresAt,authorization_id:authorizationId,encrypted_token:sealInstagramToken(account.token,this.store.key(),workspace,account.accountId)});
      try{
        await this.store.content('grant_scopes',{workspace,user:user.id,connection:connection.id,authorization_id:authorizationId,scopes:account.scopes});
        await this.provider.subscribe(account.token,account.accountId);
        return await this.store.server('activate',{workspace,user:user.id,connection:connection.id,authorization_id:authorizationId});
      }catch(error){await this.store.server('reauthorize',{workspace,connection:connection.id,authorization_id:authorizationId});throw error;}
    }catch(error){if(error instanceof InstagramFailure)throw new HttpException('Instagram could not complete the connection. Check your account permissions and start again.',error.code===190?401:502);throw error;}
  }
  @Delete('connections/:connection')
  async disconnect(@Param('workspace') workspace:string,@Param('connection') connection:string,@Headers('authorization') auth?:string){const {client}=await this.store.access(workspace,auth,'owner');await this.store.userRpc(client,'instagram_disconnect',{target:workspace,connection:id(connection)});return {disconnected:true};}
  @Post('sync') @HttpCode(200)
  async sync(@Param('workspace') workspace:string,@Headers('authorization') auth?:string){
    const {client,user}=await this.store.access(workspace,auth,'write');
    if(!await this.store.ready())throw new ServiceUnavailableException('Instagram is not available yet.');
    const now=Date.now();for(const [key,time] of this.syncAttempts)if(time<now-30000)this.syncAttempts.delete(key);
    if(this.syncAttempts.has(workspace))throw new HttpException('Instagram was just checked. Please wait 30 seconds before syncing again.',429);
    this.syncAttempts.set(workspace,now);
    const routes=await this.routes(workspace,user.id);
    const boundAccounts=[...routes.values()].filter(route=>this.store.unifiedUsable(route)&&validId(route.connection_id)).map(route=>route.connection_id);
    let connections=client.from('channel_connections').select('id,display_name,status').eq('workspace_id',workspace).eq('channel','Instagram');
    // Content authorization has its own connecting/reauthorize lifecycle. A usable
    // bound messaging credential remains eligible during that separate handshake.
    connections=boundAccounts.length?connections.or(`status.eq.connected,id.in.(${boundAccounts.join(',')})`):connections.eq('status','connected');
    const {data,error}=await connections.order('created_at').limit(5);this.db.check(error);
    const accounts=[];
    for(const connection of data||[]){
      const route=routes.get(connection.id);
      let conversations=0,received=0,hasMore=false,problem:string|null=null,providerError:InstagramFailure|null=null;
      try{
        const credential=route?await this.store.unified('credential',{workspace,connection:connection.id}):await this.store.server('credential',{workspace,connection:connection.id});
        if(!credential||route&&(!this.store.unifiedUsable(credential)||!credential.encrypted_token))throw new InstagramFailure(190);
        if(route&&!this.unified)throw new ServiceUnavailableException('Instagram messaging is not configured.');
        const token=route?openInstagramUnifiedToken(credential.encrypted_token,this.store.key(),workspace,credential.account_id,credential.parent_app_id):openInstagramToken(credential.encrypted_token,this.store.key(),workspace,credential.account_id);
        const result=route?await this.unified!.recentIncoming(token,credential.account_id):await this.provider.recentIncoming(token,credential.account_id);
        await this.store.access(workspace,auth,'write');
        const current=route?await this.store.unified('credential',{workspace,connection:connection.id}):await this.store.server('credential',{workspace,connection:connection.id});
        if(!current||current.authorization_id!==credential.authorization_id||route&&!this.store.unifiedUsable(current))throw new InstagramFailure(190);
        for(let offset=0;offset<result.events.length;offset+=250){const payload={events:result.events.slice(offset,offset+250)};if(route)await this.store.unified('inbound',{...payload,parent_app_id:credential.parent_app_id,authorization_id:credential.authorization_id});else await this.store.server('inbound',payload);}
        // Separate from message de-duplication so Refresh can repair existing
        // generated labels without changing a name that a teammate has edited.
        if(route&&'profiles' in result&&Array.isArray(result.profiles)&&result.profiles.length)await this.store.unified('profiles',{workspace,user:user.id,connection:connection.id,account_id:credential.account_id,parent_app_id:credential.parent_app_id,authorization_id:credential.authorization_id,profiles:result.profiles});
        conversations=result.conversationCount;received=result.events.length;hasMore=result.hasMore;
      }catch(error){
        if(!(error instanceof InstagramFailure))throw error;
        providerError=error;
        problem=error.code===190?(route?'Instagram messaging access needs to be renewed.':'Reconnect this Instagram account.'):`Instagram could not provide messages (code ${error.code}).`;
      }
      // Fixed outcome and sanitized scalar diagnostics only: no account IDs, usernames,
      // tokens, request URLs, raw provider messages, or trace identifiers enter logs.
      this.logger.log(JSON.stringify({event:'instagram_recovery',outcome:providerError?'failed':hasMore?'incomplete':'complete',
        conversations:providerError?null:conversations,eventsSubmitted:received,hasMore:providerError?null:hasMore,
        httpStatus:providerError?.httpStatus??null,code:providerError?.code??null,subcode:providerError?.subcode??null,isTransient:providerError?.isTransient??null}));
      accounts.push({connectionId:connection.id,username:connection.display_name,conversations,received,hasMore,problem});
    }
    return {accounts,checkedAt:new Date().toISOString()};
  }
  @Get('conversations') @Header('Cache-Control','private, no-store')
  async conversations(@Param('workspace') workspace:string,@Query('contact') contact:string|undefined,@Query('page') value:unknown,@Headers('authorization') auth?:string){
    const {client,user}=await this.store.access(workspace,auth),n=page(value);if(contact!==undefined){id(contact);await requireContact(client,this.db,workspace,contact);}
    const routes=await this.routes(workspace,user.id);
    let query=client.from('conversations').select('*,channel_connections!inner(channel,status)',{count:'exact'}).eq('workspace_id',workspace).eq('channel_connections.channel','Instagram').not('external_participant','is',null);if(contact)query=query.eq('contact_id',contact);
    const {data,error,count}=await query.order('last_inbound_at',{ascending:false}).order('id').range(n*25,n*25+24);this.db.check(error);
    const contacts=await linkedContacts(client,this.db,workspace,(data||[]).map(row=>row.contact_id));
    const selfTests=new Set<string>();
    if(data?.length){const tests=await client.from('messages').select('conversation_id').eq('workspace_id',workspace).in('conversation_id',data.map(row=>row.id)).eq('direction','inbound').eq('kind','instagram_self_test');this.db.check(tests.error);for(const row of tests.data||[])selfTests.add(row.conversation_id);}
    return {rows:(data||[]).map(row=>({...row,selfTest:!routes.has(row.connection_id)&&selfTests.has(row.id),contact:contacts[row.contact_id]||null,canReply:Boolean(this.canMessage({id:row.connection_id,status:row.channel_connections?.status},routes)&&row.last_inbound_at&&Date.parse(row.last_inbound_at)>Date.now()-86400000)})),total:count||0,page:n,pageSize:25};
  }
  @Get('conversations/:thread/messages') @Header('Cache-Control','private, no-store')
  async messages(@Param('workspace') workspace:string,@Param('thread') thread:string,@Query('page') value:unknown,@Headers('authorization') auth?:string){
    const {client,user}=await this.store.access(workspace,auth),n=page(value);const conversation=await client.from('conversations').select('*,channel_connections!inner(channel,status)').eq('workspace_id',workspace).eq('channel_connections.channel','Instagram').eq('id',id(thread)).maybeSingle();this.db.check(conversation.error);if(!conversation.data)throw new HttpException('Conversation not found',404);
    const routes=await this.routes(workspace,user.id);
    const {data,error,count}=await client.from('messages').select('*',{count:'exact'}).eq('workspace_id',workspace).eq('conversation_id',thread).order('created_at',{ascending:false}).order('id').range(n*50,n*50+49);this.db.check(error);return {rows:(data||[]).reverse(),total:count||0,page:n,pageSize:50,canReply:Boolean(this.canMessage({id:conversation.data.connection_id,status:conversation.data.channel_connections?.status},routes)&&conversation.data.last_inbound_at&&Date.parse(conversation.data.last_inbound_at)>Date.now()-86400000)};
  }
  @Post('conversations/:thread/messages')
  async send(@Param('workspace') workspace:string,@Param('thread') thread:string,@Body() body:Record<string,unknown>,@Headers('authorization') auth?:string){
    const {client,user}=await this.store.access(workspace,auth,'write');if(!await this.store.ready())throw new ServiceUnavailableException('Instagram is not available yet.');
    const request=id(text(body?.requestId,36)),content=text(body?.body,1000);id(thread);
    const routes=await this.routes(workspace,user.id);
    let route:InstagramUnifiedRoute|undefined;
    if(routes.size){const result=await client.from('conversations').select('connection_id').eq('workspace_id',workspace).eq('id',thread).maybeSingle();this.db.check(result.error);if(!result.data)throw new HttpException('Conversation not found',404);route=routes.get(result.data.connection_id);}
    if(route&&!this.unified)throw new ServiceUnavailableException('Instagram messaging is not configured.');
    const prepared=await this.store.userRpc(client,route?'instagram_unified_prepare_send':'instagram_prepare_send',{target:workspace,thread,request_id:request,content});if(!prepared.created)return prepared.message;
    let providerId:string|undefined,status='unknown',errorCode:string|undefined;let credential:(InstagramUnifiedRoute&{encrypted_token:string})|{encrypted_token:string;account_id:string;authorization_id:string}|null=null;
    try{
      credential=route?await this.store.unified('credential',{workspace,connection:prepared.connection_id}):await this.store.server('credential',{workspace,connection:prepared.connection_id});if(!credential)throw new InstagramFailure(190);
      if(route&&credential.authorization_id!==prepared.authorization_id)throw new HttpException('Instagram authorization changed. Try the reply again.',409);
      if(route&&(!this.store.unifiedUsable(credential as InstagramUnifiedRoute)||!credential.encrypted_token))throw new InstagramFailure(190);
      await this.store.access(workspace,auth,'write');
      if(route){const token=openInstagramUnifiedToken(credential.encrypted_token,this.store.key(),workspace,credential.account_id,route.parent_app_id);providerId=await this.unified!.send(token,credential.account_id,prepared.recipient,content);}
      else{const self=await client.from('messages').select('id').eq('workspace_id',workspace).eq('conversation_id',thread).eq('direction','inbound').eq('kind','instagram_self_test').limit(1);this.db.check(self.error);const token=openInstagramToken(credential.encrypted_token,this.store.key(),workspace,credential.account_id);providerId=self.data?.length?await this.provider.sendSelf(token,prepared.recipient,content):await this.provider.send(token,credential.account_id,prepared.recipient,content);}status='accepted';
    }catch(error){if(error instanceof InstagramFailure){status=error.uncertain?'unknown':'failed';errorCode=String(error.code);if(error.code===190&&credential&&(!route||credential.authorization_id===prepared.authorization_id)){const payload={workspace,connection:prepared.connection_id,authorization_id:credential.authorization_id};if(route)await this.store.unified('reauthorize',payload);else await this.store.server('reauthorize',payload);}}else if(error instanceof HttpException&&error.getStatus()===409){status='failed';errorCode='authorization_changed';}else if(error instanceof HttpException&&error.getStatus()===403){status='failed';errorCode='access_removed';}else{status='unknown';errorCode='connection_error';}}
    const result={workspace,request,provider_id:providerId,status,error_code:errorCode};return route?this.store.unified('finish_send',{...result,parent_app_id:route.parent_app_id,authorization_id:prepared.authorization_id}):this.store.server('finish_send',result);
  }
}
type RawRequest={rawBody?:Buffer};
@Controller('v1/meta/instagram-unified')
export class InstagramUnifiedWebhookController {
  private readonly logger=new Logger(InstagramUnifiedWebhookController.name);
  constructor(private readonly store:InstagramStore){}
  @Get() @Header('Content-Type','text/plain; charset=utf-8') @Header('Cache-Control','no-store')
  verify(@Query('hub.mode') mode:unknown,@Query('hub.verify_token') token:unknown,@Query('hub.challenge') challenge:unknown){
    const expected=process.env.INSTAGRAM_WEBHOOK_VERIFY_TOKEN||'';if(!expected)throw new ServiceUnavailableException('Instagram messaging is not configured.');
    if(mode!=='subscribe'||typeof token!=='string'||Buffer.byteLength(token)!==Buffer.byteLength(expected)||!timingSafeEqual(Buffer.from(token),Buffer.from(expected))||typeof challenge!=='string'||!/^\d{1,2000}$/.test(challenge))throw new HttpException('Verification failed',403);return challenge;
  }
  @Post() @HttpCode(200)
  async webhook(@Req() request:RawRequest,@Headers('x-hub-signature-256') signature:unknown,@Body() body:unknown){
    const secret=process.env.META_APP_SECRET||'',parent=process.env.META_APP_ID||'';
    if(!secret||!/^\d{5,40}$/.test(parent))throw new ServiceUnavailableException('Instagram messaging is not configured.');
    if(!request.rawBody||!validWebhook(request.rawBody,signature,secret))throw new HttpException('Invalid webhook signature',401);
    let stats=instagramWebhookStats(body),events;
    try{
      const rows=await this.store.unified('routable',{account_ids:instagramWebhookAccountIds(body)});
      if(!Array.isArray(rows))throw new ServiceUnavailableException('Instagram messaging routing is unavailable.');
      const accounts=new Set<string>(rows.filter(row=>row.parent_app_id===parent&&typeof row.account_id==='string').map(row=>row.account_id));
      stats=instagramWebhookStats(body,accounts);events=instagramEvents(body,accounts).filter(event=>event.kind!=='instagram_self_test');
    }catch(error){if(!(error instanceof InstagramEventError))throw error;this.logger.warn(JSON.stringify({event:'instagram_unified_webhook',...stats,result:'invalid',reason:error.reason}));throw new BadRequestException('Invalid Instagram event');}
    try{if(events.length)await this.store.unified('inbound',{parent_app_id:parent,events});}
    catch(error){this.logger.warn(JSON.stringify({event:'instagram_unified_webhook',...stats,result:'persistence_failed',eventsSubmitted:events.length}));throw error;}
    this.logger.log(JSON.stringify({event:'instagram_unified_webhook',...stats,result:events.length?'submitted':'ignored',eventsSubmitted:events.length}));return {received:true};
  }
}
@Controller('v1/meta/instagram')
export class InstagramWebhookController {
  private readonly logger=new Logger(InstagramWebhookController.name);
  constructor(private readonly store:InstagramStore){}
  @Get() @Header('Content-Type','text/plain; charset=utf-8') @Header('Cache-Control','no-store')
  verify(@Query('hub.mode') mode:unknown,@Query('hub.verify_token') token:unknown,@Query('hub.challenge') challenge:unknown){
    const expected=process.env.INSTAGRAM_WEBHOOK_VERIFY_TOKEN||'';if(!expected)throw new ServiceUnavailableException('Instagram is not configured');
    if(mode!=='subscribe'||typeof token!=='string'||Buffer.byteLength(token)!==Buffer.byteLength(expected)||!timingSafeEqual(Buffer.from(token),Buffer.from(expected))||typeof challenge!=='string'||!/^\d{1,2000}$/.test(challenge))throw new HttpException('Verification failed',403);return challenge;
  }
  @Post() @HttpCode(200)
  async webhook(@Req() request:RawRequest,@Headers('x-hub-signature-256') signature:unknown,@Body() body:unknown){
    const secret=process.env.INSTAGRAM_WEBHOOK_SECRET||'';if(!secret)throw new ServiceUnavailableException('Instagram is not configured');
    if(!request.rawBody||!validWebhook(request.rawBody,signature,secret))throw new HttpException('Invalid webhook signature',401);
    let stats=instagramWebhookStats(body),events;
    try{
      const accounts=await this.store.routableWebhookAccounts(instagramWebhookAccountIds(body));
      stats=instagramWebhookStats(body,accounts);
      events=instagramEvents(body,accounts);
    }catch(error){
      if(!(error instanceof InstagramEventError))throw error;
      this.logger.warn(JSON.stringify({event:'instagram_webhook',...stats,result:'invalid',reason:error.reason}));
      throw new BadRequestException('Invalid Instagram event');
    }
    try{if(events.length)await this.store.server('inbound',{events});}
    catch(error){this.logger.warn(JSON.stringify({event:'instagram_webhook',...stats,result:'persistence_failed',eventsSubmitted:events.length}));throw error;}
    this.logger.log(JSON.stringify({event:'instagram_webhook',...stats,result:events.length?'submitted':'ignored',eventsSubmitted:events.length}));
    return {received:true};
  }
  @Post('deauthorize') @HttpCode(200)
  async deauthorize(@Body() body:{signed_request?:unknown}){let user;try{user=signedMetaRequest(body?.signed_request,process.env.INSTAGRAM_WEBHOOK_SECRET||'').user_id;}catch{throw new HttpException('Invalid Meta request',401);}await this.store.server('revoke',{user_id:user});return {received:true};}
  @Post('delete') @HttpCode(200)
  async deletion(@Body() body:{signed_request?:unknown}){
    let user;try{user=signedMetaRequest(body?.signed_request,process.env.INSTAGRAM_WEBHOOK_SECRET||'').user_id;}catch{throw new HttpException('Invalid Meta request',401);}
    const origin=process.env.INSTAGRAM_PUBLIC_API_ORIGIN||'';if(!/^https:\/\/[a-z0-9.-]+$/.test(origin))throw new ServiceUnavailableException('Deletion status is not available yet.');const result=await this.store.server('delete_request',{user_id:user});return {url:`${origin}/v1/meta/instagram/deletions/${result.id}`,confirmation_code:result.id};
  }
  @Get('deletions/:request') @Header('Cache-Control','no-store')
  async deletionStatus(@Param('request') request:string){const result=await this.store.server('deletion_status',{id:id(request)});if(!result)throw new HttpException('Request not found',404);return {confirmation_code:result.id,status:result.status==='completed'?'completed':'pending',message:result.status==='completed'?'Your request has been processed.':'Your request has been received and Instagram access has been disconnected. Data removal is pending review.'};}
}
