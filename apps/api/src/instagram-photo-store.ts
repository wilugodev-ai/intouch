import {BadRequestException,HttpException,Injectable,OnModuleDestroy,OnModuleInit,ServiceUnavailableException} from '@nestjs/common';
import {Storage,File} from '@google-cloud/storage';
import {InstagramStore} from './instagram-store';
import {assertPhotoBinding,INSTAGRAM_PHOTO_SLOTS,INSTAGRAM_PHOTO_TTL,MAX_INSTAGRAM_PHOTO_BYTES,PhotoBinding,photoBinding,PhotoReference,signPhotoReference,verifyPhotoReference} from './instagram-photo-rules';

const PREFIX='instagram-photo-staging/v1/';
type Decoded={buffer:Buffer;size:number;width:number;height:number;digest:string;inputDigest:string};
type Stored={ref:PhotoReference;size:number;width:number;height:number;inputDigest:string;generation:string};
function code(error:unknown){return error&&typeof error==='object'&&'code' in error?Number(error.code):0;}

@Injectable()
export class InstagramPhotoStore implements OnModuleInit,OnModuleDestroy {
  private readonly bucketName=process.env.ATTACHMENTS_BUCKET||'';
  private readonly cloud=new Storage();
  private timer?:ReturnType<typeof setInterval>;
  private sweeping=false;
  private downloads=0;
  private pageToken?:string;
  constructor(private readonly instagram:InstagramStore){}
  private bucket(){if(!this.bucketName)throw new ServiceUnavailableException('Photo uploads are not available yet.');return this.cloud.bucket(this.bucketName);}
  private path(workspace:string,connection:string,slot:number){return `${PREFIX}${workspace}/${connection}/${slot}.jpg`;}
  private origin(){const origin=process.env.INSTAGRAM_PUBLIC_API_ORIGIN||'';if(!/^https:\/\/[a-z0-9.-]+$/.test(origin))throw new ServiceUnavailableException('Photo uploads are not available yet.');return origin;}
  configured(){this.bucket();this.origin();this.instagram.key();}
  onModuleInit(){if(this.bucketName){void this.sweep();this.timer=setInterval(()=>void this.sweep(),60_000);this.timer.unref();}}
  onModuleDestroy(){if(this.timer)clearInterval(this.timer);}
  // Bounded, cursor-based cleanup also runs when a new upload arrives. Expiry blocks reads immediately,
  // even if Cloud Run is idle; physical deletion resumes on the next active instance/startup.
  async sweep(){
    if(this.sweeping||!this.bucketName)return;this.sweeping=true;
    try{
      const [files,next]=await this.bucket().getFiles({prefix:PREFIX,autoPaginate:false,maxResults:100,pageToken:this.pageToken});
      this.pageToken=next?.pageToken;
      for(const file of files){const expiry=Number(file.metadata.metadata?.expires);if(Number.isSafeInteger(expiry)&&expiry<=Date.now())await this.expire(file);}
    }catch{console.warn('instagram_photo_cleanup_failed');}finally{this.sweeping=false;}
  }
  private async expire(file:File){
    if(!/^instagram-photo-staging\/v1\/[a-f0-9-]{36}\/[a-f0-9-]{36}\/[0-9]\.jpg$/.test(file.name))return;
    try{await file.delete({ifGenerationMatch:String(file.metadata.generation)});}catch(error){if(![404,412].includes(code(error)))throw error;}
  }
  private async read(file:File):Promise<Stored|null>{
    try{
      const [metadata]=await file.getMetadata(),m=metadata.metadata||{};
      const ref=JSON.parse(String(m.reference)) as PhotoReference;
      photoBinding(ref);
      const size=Number(metadata.size),width=Number(m.width),height=Number(m.height);
      if(!Number.isSafeInteger(ref.expires)||!Number.isInteger(ref.slot)||ref.slot<0||ref.slot>=INSTAGRAM_PHOTO_SLOTS||file.name!==this.path(ref.workspace,ref.connection,ref.slot)||!Number.isSafeInteger(size)||size<1||size>MAX_INSTAGRAM_PHOTO_BYTES||!Number.isInteger(width)||!Number.isInteger(height)||!/^[a-f0-9]{64}$/.test(ref.digest)||!/^[a-f0-9]{64}$/.test(String(m.inputDigest)))throw Error('metadata');
      if(ref.expires<=Date.now()){await this.expire(file);return null;}
      return {ref,size,width,height,inputDigest:String(m.inputDigest),generation:String(metadata.generation)};
    }catch(error){if(code(error)===404)return null;throw new ServiceUnavailableException('Photo storage is temporarily unavailable.');}
  }
  private view(stored:Stored){return {uploadRef:signPhotoReference(this.instagram.key(),'upload',stored.ref),expiresAt:new Date(stored.ref.expires).toISOString(),size:stored.size,width:stored.width,height:stored.height};}
  async upload(binding:PhotoBinding,photo:Decoded){
    this.configured();binding=photoBinding(binding);void this.sweep();
    // Fixed slots plus create-only generations enforce the cap across API instances, not just in memory.
    for(let attempt=0;attempt<INSTAGRAM_PHOTO_SLOTS;attempt++){
      const slots=await Promise.all(Array.from({length:INSTAGRAM_PHOTO_SLOTS},(_,slot)=>this.read(this.bucket().file(this.path(binding.workspace,binding.connection,slot)))));
      const existing=slots.find(item=>item?.ref.request===binding.request);
      if(existing){assertPhotoBinding(existing.ref,binding);if(existing.inputDigest!==photo.inputDigest)throw new HttpException('This preparation already uses another photo. Start a new preparation.',409);return this.view(existing);}
      const slot=slots.findIndex(value=>value===null);if(slot<0)throw new HttpException('Ten photos are already being prepared for this account. Wait for the temporary uploads to expire.',429);
      const ref:PhotoReference={...binding,slot,expires:Date.now()+INSTAGRAM_PHOTO_TTL,digest:photo.digest};
      const file=this.bucket().file(this.path(binding.workspace,binding.connection,slot));
      try{
        await file.save(photo.buffer,{resumable:false,preconditionOpts:{ifGenerationMatch:0},metadata:{contentType:'image/jpeg',cacheControl:'private, no-store',metadata:{reference:JSON.stringify(ref),expires:String(ref.expires),width:String(photo.width),height:String(photo.height),inputDigest:photo.inputDigest}}});
        const stored=await this.read(file);if(!stored)throw Error('expired');return this.view(stored);
      }catch(error){if(code(error)===412)continue;throw new ServiceUnavailableException('The photo could not be uploaded. Please try again.');}
    }
    throw new HttpException('Other photos are uploading. Try again in a moment.',429);
  }
  private async resolve(ref:PhotoReference){
    const file=this.bucket().file(this.path(ref.workspace,ref.connection,ref.slot)),stored=await this.read(file);
    if(!stored||JSON.stringify(stored.ref)!==JSON.stringify(ref))throw new BadRequestException('This photo has expired. Prepare a new post.');
    return {file,stored};
  }
  async imageUrl(binding:PhotoBinding,uploadRef:unknown){
    const ref=verifyPhotoReference(this.instagram.key(),'upload',uploadRef);assertPhotoBinding(ref,binding);await this.resolve(ref);
    return `${this.origin()}/v1/instagram-media/photo?ref=${signPhotoReference(this.instagram.key(),'fetch',ref)}`;
  }
  async download(value:unknown){
    const ref=verifyPhotoReference(this.instagram.key(),'fetch',value);
    if(this.downloads>=4)throw new HttpException('Photo delivery is busy. Try again shortly.',429);
    this.downloads++;
    try{
      const {stored}=await this.resolve(ref);
      // Pin the GCS generation so a reused slot can never return a different photo.
      const stream=this.bucket().file(this.path(ref.workspace,ref.connection,ref.slot),{generation:stored.generation}).createReadStream();
      const timer=setTimeout(()=>stream.destroy(new Error('Photo delivery timed out')),30_000);timer.unref();
      let released=false;const release=()=>{if(!released){released=true;clearTimeout(timer);this.downloads--;}};
      stream.once('close',release).once('end',release).once('error',release);
      return {stream,size:stored.size};
    }catch(error){this.downloads--;throw error;}
  }
  async discard(binding:PhotoBinding,uploadRef:unknown){
    const ref=verifyPhotoReference(this.instagram.key(),'upload',uploadRef);assertPhotoBinding(ref,binding);
    const {file}=await this.resolve(ref);await this.expire(file);
  }
}
