import {BadRequestException} from '@nestjs/common';
import {createHash,createHmac,timingSafeEqual} from 'node:crypto';
import sharp from 'sharp';
import {validId} from './attachment-rules';

export const MAX_INSTAGRAM_PHOTO_BYTES=8*1024*1024;
export const INSTAGRAM_PHOTO_TTL=60*60*1000;
export const INSTAGRAM_PHOTO_SLOTS=10;
export type PhotoBinding={workspace:string;connection:string;authorization:string;request:string};
export type PhotoReference=PhotoBinding & {slot:number;expires:number;digest:string};
export type PhotoFile={buffer:Buffer;size:number;mimetype:string};

export async function decodeInstagramPhoto(file?:PhotoFile){
  if(!file||file.size!==file.buffer.length||!file.size||file.size>MAX_INSTAGRAM_PHOTO_BYTES||file.mimetype!=='image/jpeg'||!file.buffer.subarray(0,3).equals(Buffer.from([255,216,255])))throw new BadRequestException('Choose a JPEG photo up to 8 MB.');
  try{
    const decoder=sharp(file.buffer,{failOn:'warning',limitInputPixels:40_000_000});
    const metadata=await decoder.metadata();
    if(metadata.format!=='jpeg'||!metadata.width||!metadata.height||(metadata.pages??1)!==1)throw Error('format');
    const rotate=[5,6,7,8].includes(metadata.orientation??1),width=rotate?metadata.height:metadata.width,height=rotate?metadata.width:metadata.height;
    if(width/height<0.8||width/height>1.91)throw new BadRequestException('Use a photo with an aspect ratio between 4:5 and 1.91:1.');
    // Full decoding rejects truncated images; re-encoding removes EXIF/GPS and trailing data.
    const {data,info}=await decoder.rotate().resize({width:Math.min(1440,Math.max(320,width))}).toColourspace('srgb').jpeg({quality:90}).toBuffer({resolveWithObject:true});
    if(data.length>MAX_INSTAGRAM_PHOTO_BYTES)throw Error('size');
    return {buffer:data,size:data.length,width:info.width,height:info.height,inputDigest:createHash('sha256').update(file.buffer).digest('hex'),digest:createHash('sha256').update(data).digest('hex')};
  }catch(error){if(error instanceof BadRequestException)throw error;throw new BadRequestException('This JPEG could not be read. Choose a complete photo under 40 megapixels.');}
}

export function photoBinding(value:PhotoBinding){
  if(![value.workspace,value.connection,value.authorization,value.request].every(id=>typeof id==='string'&&validId(id)))throw new BadRequestException('Invalid photo reference.');
  return {workspace:value.workspace.toLowerCase(),connection:value.connection.toLowerCase(),authorization:value.authorization.toLowerCase(),request:value.request.toLowerCase()};
}
export function signPhotoReference(key:Buffer,purpose:'upload'|'fetch',reference:PhotoReference){
  const data=Buffer.from(JSON.stringify(reference)).toString('base64url');
  return `${data}.${createHmac('sha256',key).update(`instagram-photo-v1:${purpose}:${data}`).digest('base64url')}`;
}
export function verifyPhotoReference(key:Buffer,purpose:'upload'|'fetch',value:unknown,now=Date.now()):PhotoReference{
  const invalid=()=>new BadRequestException('This photo has expired. Choose it again and prepare a new post.');
  if(typeof value!=='string'||value.length>1200)throw invalid();
  const [data,signature,extra]=value.split('.');if(!data||!signature||extra)throw invalid();
  const expected=createHmac('sha256',key).update(`instagram-photo-v1:${purpose}:${data}`).digest(),actual=Buffer.from(signature,'base64url');
  if(expected.length!==actual.length||!timingSafeEqual(expected,actual))throw invalid();
  let ref:PhotoReference;try{ref=JSON.parse(Buffer.from(data,'base64url').toString('utf8'));photoBinding(ref);}catch{throw invalid();}
  if(!Number.isInteger(ref.slot)||ref.slot<0||ref.slot>=INSTAGRAM_PHOTO_SLOTS||!Number.isSafeInteger(ref.expires)||ref.expires<=now||ref.expires>now+INSTAGRAM_PHOTO_TTL||typeof ref.digest!=='string'||!/^[a-f0-9]{64}$/.test(ref.digest))throw invalid();
  return ref;
}
export function assertPhotoBinding(ref:PhotoReference,binding:PhotoBinding){
  const clean=photoBinding(binding);if(Object.entries(clean).some(([key,value])=>ref[key as keyof PhotoBinding]!==value))throw new BadRequestException('This photo belongs to a different account or preparation.');
}
