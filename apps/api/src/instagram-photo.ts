import {BadRequestException,Body,CallHandler,CanActivate,Controller,ExecutionContext,Get,Header,HttpException,Injectable,NestInterceptor,Post,Query,Req,StreamableFile,UploadedFile,UseGuards,UseInterceptors} from '@nestjs/common';
import {FileInterceptor} from '@nestjs/platform-express';
import {defer,finalize} from 'rxjs';
import {validId} from './attachment-rules';
import {InstagramStore} from './instagram-store';
import {InstagramPhotoStore} from './instagram-photo-store';
import {decodeInstagramPhoto,MAX_INSTAGRAM_PHOTO_BYTES,PhotoBinding,PhotoFile} from './instagram-photo-rules';

type Request={params:{workspace:string;connection:string};headers:{authorization?:string};photo?:Omit<PhotoBinding,'request'> & {user:string}};
@Injectable()
export class InstagramPhotoAccess implements CanActivate {
  constructor(private readonly store:InstagramStore,private readonly photos:InstagramPhotoStore){}
  async canActivate(context:ExecutionContext){await this.authorize(context.switchToHttp().getRequest<Request>());return true;}
  async authorize(request:Request){
    const {workspace,connection}=request.params;if(![workspace,connection].every(validId))throw new BadRequestException('Invalid account.');
    const {user}=await this.store.access(workspace,request.headers.authorization,'owner');
    const cred=await this.store.content('context',{workspace,connection,user:user.id,...(request.photo?{authorization_id:request.photo.authorization}:{})});
    if(!Array.isArray(cred.scopes)||!cred.scopes.includes('instagram_business_content_publish'))throw new HttpException('Reconnect Instagram and allow photo publishing.',403);
    this.photos.configured();request.photo={workspace,connection,user:user.id,authorization:cred.authorization_id};
  }
}
@Injectable()
export class InstagramPhotoUploadLimit implements NestInterceptor {
  private readonly active=new Set<string>();
  intercept(context:ExecutionContext,next:CallHandler){
    const {workspace,connection}=context.switchToHttp().getRequest<Request>().params,key=`${workspace}/${connection}`;
    if(this.active.size>=2||this.active.has(key))throw new HttpException('Another photo is uploading. Try again in a moment.',429);
    this.active.add(key);return defer(()=>next.handle()).pipe(finalize(()=>this.active.delete(key)));
  }
}
@Controller('v1/instagram/:workspace/connections/:connection')
export class InstagramPhotoController {
  constructor(private readonly photos:InstagramPhotoStore,private readonly access:InstagramPhotoAccess){}
  @Post('photo-upload') @UseGuards(InstagramPhotoAccess)
  @UseInterceptors(InstagramPhotoUploadLimit,FileInterceptor('file',{limits:{fileSize:MAX_INSTAGRAM_PHOTO_BYTES,files:1,fields:1,fieldSize:64,parts:3}}))
  async upload(@Req() request:Request,@Body() body:Record<string,unknown>,@UploadedFile() file?:PhotoFile){
    if(typeof body?.requestId!=='string'||!validId(body.requestId)||Object.keys(body).some(key=>key!=='requestId'))throw new BadRequestException('Invalid preparation reference.');
    const photo=await decodeInstagramPhoto(file);await this.access.authorize(request);
    const binding={...request.photo!,request:body.requestId},uploaded=await this.photos.upload(binding,photo);
    try{await this.access.authorize(request);}catch(error){await this.photos.discard(binding,uploaded.uploadRef);throw error;}
    return uploaded;
  }
}
@Controller('v1/instagram-media')
export class InstagramPhotoMediaController {
  constructor(private readonly photos:InstagramPhotoStore){}
  @Get('photo') @Header('Cache-Control','private, no-store') @Header('X-Content-Type-Options','nosniff') @Header('Referrer-Policy','no-referrer')
  async download(@Query('ref') reference:unknown){const {stream,size}=await this.photos.download(reference);return new StreamableFile(stream,{type:'image/jpeg',length:size});}
}
