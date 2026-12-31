import {BadRequestException,Body,Controller,Get,Header,Headers,HttpException,Optional,Param,Post,Query,ServiceUnavailableException} from '@nestjs/common';
import {InstagramStore} from './instagram-store';
import {InstagramProvider,InstagramFailure} from './instagram-provider';
import {openInstagramToken,instagramId} from './instagram-rules';
import {validId} from './attachment-rules';
import {contentId,contentText,contentCursor,publicPhotoUrl,contentFingerprint,commentReference,verifyCommentReference} from './instagram-content-rules';
import {InstagramPhotoStore} from './instagram-photo-store';

type Context={workspace:string;connection:string;user:string;authorization_id:string;account_id:string;token:string;scopes:string[];role:string};
type Operation={id:string;kind:string;status:string;container_id?:string;provider_id?:string;updated_at:string;details:Record<string,unknown>};
const scope={comments:'instagram_business_manage_comments',publish:'instagram_business_content_publish',insights:'instagram_business_manage_insights'};
function uuid(value:unknown){if(typeof value!=='string'||!validId(value))throw new BadRequestException('Invalid request');return value;}
function record(value:unknown):Record<string,unknown>{return value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};}
function rows(value:Record<string,unknown>){if(!Array.isArray(value.data))throw new InstagramFailure(0);return value.data.map(record);}
function pageResult(value:Record<string,unknown>){const paging=record(value.paging),cursor=record(paging.cursors).after;return paging.next&&typeof cursor==='string'?contentCursor(cursor):null;}
function operationView(op:Operation){return {...op,status:['preparing','publishing'].includes(op.status)&&Date.parse(op.updated_at)<Date.now()-120000?'unknown':op.status};}

@Controller('v1/instagram/:workspace/connections/:connection')
export class InstagramContentController {
  constructor(private readonly store:InstagramStore,private readonly provider:InstagramProvider,@Optional() private readonly photos?:InstagramPhotoStore){}
  private args(ctx:Context){return {workspace:ctx.workspace,connection:ctx.connection,user:ctx.user,authorization_id:ctx.authorization_id};}
  private binding(ctx:Context){return [ctx.workspace,ctx.connection,ctx.authorization_id].join(':');}
  private async context(workspace:string,connection:string,auth?:string,level:'read'|'write'|'owner'='read',permission?:string):Promise<Context>{
    uuid(connection);const {user,role}=await this.store.access(workspace,auth,level);
    if(!await this.store.contentReady())throw new ServiceUnavailableException('Instagram content tools are not available yet.');
    const cred=await this.store.content('context',{workspace,connection,user:user.id});
    const scopes=Array.isArray(cred.scopes)?cred.scopes:[];
    if(permission&&!scopes.includes(permission))throw new HttpException('Reconnect Instagram and allow the permission needed for this feature.',403);
    return {workspace,connection,user:user.id,role,authorization_id:cred.authorization_id,account_id:cred.account_id,scopes,token:openInstagramToken(cred.encrypted_token,this.store.key(),workspace,cred.account_id)};
  }
  private async failure(error:unknown,ctx:Context):Promise<never>{
    if(error instanceof InstagramFailure){
      if(error.code===190){await this.store.server('reauthorize',this.args(ctx));throw new HttpException('Instagram access expired. Reconnect the account.',401);}
      if([10,200].includes(error.code))throw new HttpException('Instagram has not granted access to this feature. Check account permissions and App Review.',403);
      throw new HttpException('Instagram could not complete this request. Try refreshing; check any pending action before sending again.',502);
    }
    throw error;
  }
  @Get('content-access') @Header('Cache-Control','private, no-store')
  async access(@Param('workspace') workspace:string,@Param('connection') connection:string,@Headers('authorization') auth?:string){
    const ctx=await this.context(workspace,connection,auth);return {role:ctx.role,scopes:ctx.scopes};
  }
  @Get('media') @Header('Cache-Control','private, no-store')
  async media(@Param('workspace') workspace:string,@Param('connection') connection:string,@Query('after') after:unknown,@Headers('authorization') auth?:string){
    const ctx=await this.context(workspace,connection,auth),cursor=contentCursor(after);
    try{
      const data=await this.provider.graph(`/${ctx.account_id}/media?${new URLSearchParams({fields:'id,caption,media_type,permalink,timestamp',limit:'25',...(cursor?{after:cursor}:{})})}`,ctx.token);
      return {rows:rows(data).filter(item=>instagramId(item.id)).map(item=>({id:item.id,caption:typeof item.caption==='string'?item.caption:'',media_type:item.media_type,timestamp:item.timestamp,
        permalink:typeof item.permalink==='string'&&/^https:\/\/(www\.)?instagram\.com\//.test(item.permalink)?item.permalink:null,
        reference:commentReference(this.store.key(),this.binding(ctx)+':media',String(item.id),String(item.id))})),next:pageResult(data)};
    }catch(error){return this.failure(error,ctx);}
  }
  @Get('media/:media/comments') @Header('Cache-Control','private, no-store')
  async comments(@Param('workspace') workspace:string,@Param('connection') connection:string,@Param('media') media:string,@Query('reference') reference:unknown,@Query('after') after:unknown,@Headers('authorization') auth?:string){
    const ctx=await this.context(workspace,connection,auth,'read',scope.comments);contentId(media);
    verifyCommentReference(this.store.key(),this.binding(ctx)+':media',reference,media);const cursor=contentCursor(after);
    try{
      const data=await this.provider.graph(`/${media}/comments?${new URLSearchParams({fields:'id,text,timestamp,hidden',limit:'25',...(cursor?{after:cursor}:{})})}`,ctx.token);
      return {rows:rows(data).filter(item=>instagramId(item.id)).map(item=>({id:item.id,text:typeof item.text==='string'?item.text:'',timestamp:item.timestamp,hidden:item.hidden===true,
        reference:commentReference(this.store.key(),this.binding(ctx),String(item.id),media)})),next:pageResult(data)};
    }catch(error){return this.failure(error,ctx);}
  }
  @Get('insights') @Header('Cache-Control','private, no-store')
  async insights(@Param('workspace') workspace:string,@Param('connection') connection:string,@Query('days') days:unknown,@Headers('authorization') auth?:string){
    const ctx=await this.context(workspace,connection,auth,'read',scope.insights);if(days!==undefined&&!['7','30'].includes(String(days)))throw new BadRequestException('Choose 7 or 30 days');
    const until=Math.floor(Date.now()/86400000)*86400,since=until-Number(days||7)*86400,metrics=['views','reach','total_interactions'];
    try{
      const data=await this.provider.graph(`/${ctx.account_id}/insights?${new URLSearchParams({metric:metrics.join(','),period:'day',metric_type:'total_value',since:String(since),until:String(until)})}`,ctx.token),values=rows(data);
      return {since:new Date(since*1000).toISOString(),until:new Date(until*1000).toISOString(),rows:metrics.map(name=>{const item=values.find(item=>item.name===name),value=record(item?.total_value).value;return {name,value:typeof value==='number'&&Number.isFinite(value)?value:null};})};
    }catch(error){return this.failure(error,ctx);}
  }
  @Get('operations') @Header('Cache-Control','private, no-store')
  async operations(@Param('workspace') workspace:string,@Param('connection') connection:string,@Headers('authorization') auth?:string){
    const {user}=await this.store.access(workspace,auth);const data=await this.store.content('list',{workspace,connection:uuid(connection),user:user.id});return {rows:(data as Operation[]).map(operationView)};
  }
  private async reserve(ctx:Context,request:unknown,kind:string,details:Record<string,unknown>){
    return this.store.content('reserve',{...this.args(ctx),request:uuid(request),kind,details,fingerprint:contentFingerprint(details)});
  }
  private async finish(ctx:Context,request:string,status:string,extra:Record<string,unknown>={}){return this.store.content('finish',{...this.args(ctx),request,status,...extra});}
  private async failedOperation(ctx:Context,request:string,error:unknown){
    const uncertain=!(error instanceof InstagramFailure)||error.uncertain;
    const result=await this.finish(ctx,request,uncertain?'unknown':'failed',{error_code:error instanceof InstagramFailure?String(error.code):'connection_error'});
    if(error instanceof InstagramFailure&&error.code===190)await this.store.server('reauthorize',this.args(ctx));
    return result;
  }
  @Post('comments/:comment/actions')
  async commentAction(@Param('workspace') workspace:string,@Param('connection') connection:string,@Param('comment') comment:string,@Body() body:Record<string,unknown>,@Headers('authorization') auth?:string){
    const ctx=await this.context(workspace,connection,auth,'write',scope.comments);contentId(comment);
    const media=verifyCommentReference(this.store.key(),this.binding(ctx),body?.reference,comment);
    if(!['reply','visibility'].includes(String(body?.kind)))throw new BadRequestException('Choose a comment action');
    const kind=String(body.kind),request=uuid(body.requestId);
    if(kind==='visibility'&&typeof body.hidden!=='boolean')throw new BadRequestException('Choose whether to hide the comment');
    const details:Record<string,unknown>={comment,media,...(kind==='reply'?{text:contentText(body.text,1000)}:{hidden:body.hidden})};
    const prepared=await this.reserve(ctx,request,kind,details);if(!prepared.created)return operationView(prepared.operation);
    try{
      // Check membership and the authorization generation again immediately before the write.
      await this.store.content('context',this.args(ctx));
      const result=kind==='reply'?await this.provider.graph(`/${comment}/replies`,ctx.token,'POST',{message:details.text}):await this.provider.graph(`/${comment}`,ctx.token,'POST',{hide:body.hidden});
      if(kind==='reply'?!instagramId(result.id):result.success!==true)throw new InstagramFailure(0,true);
      return await this.finish(ctx,request,'completed',{provider_id:kind==='reply'?result.id:comment});
    }catch(error){return this.failedOperation(ctx,request,error);}
  }
  @Post('photos')
  async preparePhoto(@Param('workspace') workspace:string,@Param('connection') connection:string,@Body() body:Record<string,unknown>,@Headers('authorization') auth?:string){
    const ctx=await this.context(workspace,connection,auth,'owner',scope.publish),request=uuid(body?.requestId);
    const caption=contentText(body?.caption??'',2200,true),alt_text=contentText(body?.altText??'',1000,true);
    if(body?.uploadRef!==undefined&&body?.imageUrl!==undefined)throw new BadRequestException('Choose one photo source.');
    let image_url:string;
    if(body?.uploadRef!==undefined){
      if(!this.photos)throw new ServiceUnavailableException('Photo uploads are not available yet.');
      image_url=await this.photos.imageUrl({workspace,connection,authorization:ctx.authorization_id,request},body.uploadRef);
    }else image_url=publicPhotoUrl(body?.imageUrl);
    // Activity history must not expose the short-lived media-fetch credential.
    const details=body?.uploadRef!==undefined?{upload_ref:body.uploadRef,caption,alt_text}:{image_url,caption,alt_text};
    const prepared=await this.reserve(ctx,request,'photo',details);if(!prepared.created)return operationView(prepared.operation);
    try{
      await this.store.content('context',this.args(ctx));
      const result=await this.provider.graph(`/${ctx.account_id}/media`,ctx.token,'POST',{image_url,caption,alt_text});
      if(!instagramId(result.id))throw new InstagramFailure(0,true);
      return await this.finish(ctx,request,'processing',{container_id:result.id});
    }catch(error){return this.failedOperation(ctx,request,error);}
  }
  @Post('operations/:request/check')
  async checkPhoto(@Param('workspace') workspace:string,@Param('connection') connection:string,@Param('request') request:string,@Headers('authorization') auth?:string){
    const ctx=await this.context(workspace,connection,auth,'owner',scope.publish);uuid(request);
    const op=await this.store.content('get',{...this.args(ctx),request});if(op.kind!=='photo'||op.status!=='processing')return operationView(op);
    try{
      const result=await this.provider.graph(`/${contentId(op.container_id)}?fields=status_code`,ctx.token);
      if(result.status_code==='FINISHED')return this.finish(ctx,request,'ready');
      if(['ERROR','EXPIRED'].includes(String(result.status_code)))return this.finish(ctx,request,'failed',{error_code:String(result.status_code)});
      if(result.status_code==='PUBLISHED')return this.finish(ctx,request,'unknown',{error_code:'already_published'});
      return operationView(op);
    }catch(error){return this.failure(error,ctx);}
  }
  @Post('operations/:request/publish')
  async publishPhoto(@Param('workspace') workspace:string,@Param('connection') connection:string,@Param('request') request:string,@Body() body:Record<string,unknown>,@Headers('authorization') auth?:string){
    const ctx=await this.context(workspace,connection,auth,'owner',scope.publish);uuid(request);
    if(body?.confirm!==true)throw new BadRequestException('Confirm the photo and caption before publishing.');
    const claim=await this.store.content('claim_publish',{...this.args(ctx),request});if(!claim.claimed)return operationView(claim.operation);
    try{
      await this.store.content('context',this.args(ctx));
      const result=await this.provider.graph(`/${ctx.account_id}/media_publish`,ctx.token,'POST',{creation_id:contentId(claim.operation.container_id)});
      if(!instagramId(result.id))throw new InstagramFailure(0,true);
      return await this.finish(ctx,request,'completed',{provider_id:result.id});
    }catch(error){return this.failedOperation(ctx,request,error);}
  }
}
