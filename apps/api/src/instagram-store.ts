import {BadRequestException,HttpException,Injectable,ServiceUnavailableException} from '@nestjs/common';
import {createClient,type SupabaseClient} from '@supabase/supabase-js';
import {Database} from './database';
import {validId} from './attachment-rules';
import {instagramId,tokenKey} from './instagram-rules';
export type InstagramUnifiedRoute={connection_id:string;route:'unified';status:string;account_id:string;parent_app_id:string;authorization_id:string;expires_at:string;encrypted_token?:string;scopes?:string[]};
@Injectable()
export class InstagramStore {
  constructor(private readonly db:Database){}
  key(){try{return tokenKey(process.env.INSTAGRAM_TOKEN_ENCRYPTION_KEY||'');}catch{throw new ServiceUnavailableException('Instagram is not available yet.');}}
  configured(){
    let redirect=false;
    try{const url=new URL(process.env.INSTAGRAM_REDIRECT_URI||'');redirect=url.origin===process.env.WEB_ORIGIN&&url.pathname==='/instagram/callback'&&!url.search&&!url.hash&&(url.protocol==='https:'||['localhost','127.0.0.1'].includes(url.hostname));}catch{}
    return Boolean(redirect&&/^https:\/\/[a-z0-9.-]+$/.test(process.env.INSTAGRAM_PUBLIC_API_ORIGIN||'')&&/^\d{5,40}$/.test(process.env.INSTAGRAM_APP_ID||'')&&/^v\d{2,3}\.\d+$/.test(process.env.INSTAGRAM_GRAPH_API_VERSION||'')&&process.env.INSTAGRAM_APP_SECRET&&process.env.INSTAGRAM_WEBHOOK_SECRET&&process.env.INSTAGRAM_WEBHOOK_VERIFY_TOKEN&&process.env.SUPABASE_INSTAGRAM_SECRET_KEY&&process.env.INSTAGRAM_TOKEN_ENCRYPTION_KEY);
  }
  private service(){
    const key=process.env.SUPABASE_INSTAGRAM_SECRET_KEY||'',url=process.env.SUPABASE_URL;
    let role='';try{role=JSON.parse(Buffer.from(key.split('.')[1]||'','base64url').toString()).role;}catch{}
    if(!url||(!key.startsWith('sb_secret_')&&role!=='service_role'))throw new ServiceUnavailableException('Instagram is not available yet.');
    return createClient(url,key,{auth:{persistSession:false,autoRefreshToken:false}});
  }
  async routableWebhookAccounts(ids:string[]):Promise<ReadonlySet<string>> {
    const unique=[...new Set(ids)],accounts=new Set<string>();
    if(unique.length>1000||unique.some(value=>!instagramId(value)))throw new BadRequestException('Invalid Instagram account selection');
    if(!unique.length)return accounts;
    const client=this.service();
    for(let offset=0;offset<unique.length;offset+=100){
      // Include the subscribe/activate interval. The inbound transaction still checks
      // the current connection status and credential expiry before storing anything.
      const {data,error}=await client.from('channel_connections').select('external_account_id').eq('channel','Instagram').in('status',['connected','connecting']).in('external_account_id',unique.slice(offset,offset+100));
      if(error)throw new ServiceUnavailableException('Instagram account routing is temporarily unavailable.');
      for(const row of data||[])if(instagramId(row.external_account_id))accounts.add(row.external_account_id);
    }
    return accounts;
  }
  async server(action:string,payload:Record<string,unknown>={}){
    const {data,error}=await this.service().rpc('instagram_server',{action,payload});
    if(error){if(error.code==='23505')throw new HttpException('This Instagram account is already connected to another workspace.',409);if(error.code==='42501')throw new HttpException('Instagram access was removed. Sign in again.',403);throw new ServiceUnavailableException('Instagram could not save this operation. Please try again.');}return data;
  }
  async unified(action:string,payload:Record<string,unknown>={}){
    const {data,error}=await this.service().rpc('instagram_unified_server',{action,payload});
    if(error){if(error.code==='42501')throw new HttpException('Instagram messaging access was removed.',403);throw new ServiceUnavailableException('Instagram messaging is temporarily unavailable.');}return data;
  }
  async unifiedRoutes(workspace:string,user:string):Promise<InstagramUnifiedRoute[]>{
    const rows=await this.unified('routes',{workspace,user});if(!Array.isArray(rows))throw new ServiceUnavailableException('Instagram messaging is temporarily unavailable.');return rows;
  }
  unifiedUsable(route:InstagramUnifiedRoute){return route.status==='connected'&&route.parent_app_id===process.env.META_APP_ID&&Date.parse(route.expires_at)>Date.now();}
  async unifiedAuth(action:string,payload:Record<string,unknown>={}){
    const {data,error}=await this.service().rpc('instagram_unified_auth_server',{action,payload});
    if(error){if(error.code==='42501')throw new HttpException('Only workspace owners can connect Instagram messaging.',403);if(error.code==='23505')throw new HttpException('This Instagram account is connected to another workspace.',409);if(error.code==='23514')throw new BadRequestException('This Instagram connection could not be completed. Start again or choose another account. Existing conversations are preserved.');throw new ServiceUnavailableException('Instagram messaging connections are temporarily unavailable.');}return data;
  }
  async unifiedAuthReady(){try{this.key();return (await this.unifiedAuth('health'))?.ready===true;}catch{return false;}}
  async ready(){if(!this.configured())return false;try{this.key();return (await this.server('health'))?.ready===true;}catch{return false;}}
  async content(action:string,payload:Record<string,unknown>={}){
    const {data,error}=await this.service().rpc('instagram_content_server',{action,payload});
    if(error){if(error.code==='42501')throw new HttpException('Your role or Instagram permissions do not allow this action. Ask the owner to reconnect if permissions changed.',403);if(error.code==='23514')throw new BadRequestException('Instagram could not prepare this action. Check the connection, request and account limits.');throw new ServiceUnavailableException('Instagram content tools are not available yet. Please try again later.');}return data;
  }
  async contentReady(){if(!this.configured())return false;try{return (await this.content('health'))?.ready===true;}catch{return false;}}
  async access(workspace:string,auth?:string,level:'read'|'write'|'owner'='read'){
    if(!validId(workspace))throw new BadRequestException('Invalid workspace');
    const {client,user}=await this.db.authenticated(auth);const result=await client.from('workspace_members').select('role').eq('workspace_id',workspace).eq('user_id',user.id).maybeSingle();this.db.check(result.error);
    if(!result.data)throw new HttpException('Workspace not found',404);
    if((level==='owner'&&result.data.role!=='owner')||(level==='write'&&result.data.role==='viewer'))throw new HttpException('Your workspace role does not allow this Instagram action.',403);
    return {client,user,role:result.data.role};
  }
  async userRpc(client:SupabaseClient,name:string,args:Record<string,unknown>){const {data,error}=await client.rpc(name,args);if(error){if(error.code==='42501')throw new HttpException('Your workspace role does not allow this Instagram action.',403);if(error.code==='23514'&&error.message==='Message limit reached')throw new HttpException('Instagram message limit reached. Please try again later.',429);if(error.code==='23514')throw new BadRequestException(['instagram_prepare_send','instagram_unified_prepare_send'].includes(name)?'This reply could not be prepared. Check the conversation and the 24-hour reply window.':'The connection attempt expired or was already used. Start again.');this.db.check(error);}return data;}
}
