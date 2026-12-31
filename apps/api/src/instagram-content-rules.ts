import {createHash,createHmac,timingSafeEqual} from 'node:crypto';
import {BadRequestException} from '@nestjs/common';
import {instagramId} from './instagram-rules';

export function contentId(value:unknown){if(!instagramId(value))throw new BadRequestException('Invalid Instagram item');return value;}
export function contentText(value:unknown,max:number,empty=false){if(typeof value!=='string'||value.length>max||(!empty&&!value.trim()))throw new BadRequestException('Check the text length');return value.trim();}
export function contentCursor(value:unknown){if(value===undefined||value==='')return '';if(typeof value!=='string'||value.length>2000||!/^[a-zA-Z0-9_=-]+$/.test(value))throw new BadRequestException('Invalid page cursor');return value;}
export function publicPhotoUrl(value:unknown){
  if(typeof value!=='string'||value.length>2048)throw new BadRequestException('Use a public HTTPS photo URL');
  let url:URL;try{url=new URL(value);}catch{throw new BadRequestException('Use a public HTTPS photo URL');}
  // Touchlumo never fetches this URL. Meta downloads the photo after an explicit user action.
  if(url.protocol!=='https:'||url.username||url.password||url.port&&url.port!=='443'||url.hash||!url.hostname.includes('.')||/^[\d.]+$/.test(url.hostname)||url.hostname.includes(':')||/(^|\.)(localhost|local|internal|test|invalid|example)$/.test(url.hostname))throw new BadRequestException('Use a public HTTPS photo URL');
  return url.toString();
}
export function contentFingerprint(value:unknown){return createHash('sha256').update(JSON.stringify(value)).digest('hex');}
export function commentReference(key:Buffer,binding:string,comment:string,media:string){
  const data=Buffer.from(JSON.stringify({comment,media,expires:Date.now()+600000})).toString('base64url');
  return data+'.'+createHmac('sha256',key).update('instagram-comment:'+binding+':'+data).digest('base64url');
}
export function verifyCommentReference(key:Buffer,binding:string,value:unknown,comment:string){
  try{
    if(typeof value!=='string'||value.length>1000)throw Error();
    const [data,signature,...extra]=value.split('.');if(extra.length)throw Error();
    const actual=Buffer.from(signature,'base64url'),expected=createHmac('sha256',key).update('instagram-comment:'+binding+':'+data).digest();
    if(actual.length!==expected.length||!timingSafeEqual(actual,expected))throw Error();
    const item=JSON.parse(Buffer.from(data,'base64url').toString());if(item.comment!==comment||!instagramId(item.media)||!Number.isFinite(item.expires)||item.expires<Date.now())throw Error();return item.media as string;
  }catch{throw new BadRequestException('Refresh the comments before continuing.');}
}
