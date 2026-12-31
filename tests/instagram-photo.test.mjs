import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {randomBytes,randomUUID} from 'node:crypto';
import {Readable} from 'node:stream';
const require=createRequire(new URL('../apps/api/package.json',import.meta.url));require('reflect-metadata');
const sharp=require('sharp'),{Module,HttpException}=require('@nestjs/common'),{NestFactory}=require('@nestjs/core');
const {InstagramPhotoStore}=require('./dist/instagram-photo-store'),{InstagramStore}=require('./dist/instagram-store');
const {InstagramPhotoController,InstagramPhotoMediaController,InstagramPhotoAccess,InstagramPhotoUploadLimit}=require('./dist/instagram-photo');
const {InstagramContentController}=require('./dist/instagram-content');
const {decodeInstagramPhoto,signPhotoReference,verifyPhotoReference,assertPhotoBinding,MAX_INSTAGRAM_PHOTO_BYTES,INSTAGRAM_PHOTO_TTL}=require('./dist/instagram-photo-rules');
const jpeg=await sharp({create:{width:400,height:400,channels:3,background:'#abd860'}}).jpeg().toBuffer();
const file=(buffer=jpeg)=>({buffer,size:buffer.length,mimetype:'image/jpeg'});
const binding=()=>({workspace:randomUUID(),connection:randomUUID(),authorization:randomUUID(),request:randomUUID()});

function storageHarness(){
  const key=randomBytes(32),objects=new Map();let generation=0;
  const bucket={file(name,options={}){return {
    name,metadata:{},
    async getMetadata(){const value=objects.get(name);if(!value)throw {code:404};this.metadata=value.metadata;return [value.metadata];},
    async save(buffer,options){assert.equal(options.preconditionOpts.ifGenerationMatch,0);if(objects.has(name))throw {code:412};objects.set(name,{buffer:Buffer.from(buffer),metadata:{...options.metadata,size:buffer.length,generation:String(++generation)}});},
    async delete(options){const value=objects.get(name);if(!value)throw {code:404};assert.equal(String(options.ifGenerationMatch),value.metadata.generation);objects.delete(name);},
    createReadStream(){const value=objects.get(name);assert.equal(options.generation,value.metadata.generation);return Readable.from([value.buffer]);}
  };},async getFiles(options){assert.equal(options.maxResults,100);return [[...objects].filter(([name])=>name.startsWith(options.prefix)).slice(0,100).map(([name,value])=>({...bucket.file(name),metadata:value.metadata}))];}};
  const store=new InstagramPhotoStore({key:()=>key});store.bucketName='private-test';store.cloud={bucket:()=>bucket};
  return {store,key,objects};
}

test('JPEG upload fully decodes, removes metadata, and rejects malformed/oversize/non-JPEG/bad-ratio files',async()=>{
  const decoded=await decodeInstagramPhoto(file());assert.equal(decoded.width,400);assert.equal(decoded.height,400);assert.equal((await sharp(decoded.buffer).metadata()).format,'jpeg');
  for(const bad of [undefined,file(Buffer.from([255,216,255,0])),file(Buffer.alloc(MAX_INSTAGRAM_PHOTO_BYTES+1)),{...file(),mimetype:'image/png'},file(jpeg.subarray(0,jpeg.length-15))])await assert.rejects(decodeInstagramPhoto(bad),error=>error.getStatus()===400);
  const wide=await sharp({create:{width:600,height:100,channels:3,background:'red'}}).jpeg().toBuffer();await assert.rejects(decodeInstagramPhoto(file(wide)),/aspect ratio/);
  const exif=await sharp(jpeg).withMetadata({orientation:6}).toBuffer(),clean=await decodeInstagramPhoto(file(exif));assert.equal((await sharp(clean.buffer).metadata()).exif,undefined);
});

test('Photo references isolate workspace/account/authorization/request and signed fetch purpose/expiry',()=>{
  const key=randomBytes(32),bind=binding(),ref={...bind,slot:0,expires:Date.now()+60_000,digest:'a'.repeat(64)};
  const upload=signPhotoReference(key,'upload',ref),fetch=signPhotoReference(key,'fetch',ref);
  assert.deepEqual(verifyPhotoReference(key,'upload',upload),ref);assertPhotoBinding(ref,bind);
  for(const name of ['workspace','connection','authorization','request'])assert.throws(()=>assertPhotoBinding(ref,{...bind,[name]:randomUUID()}));
  assert.throws(()=>verifyPhotoReference(key,'fetch',upload));assert.throws(()=>verifyPhotoReference(key,'upload',fetch));assert.throws(()=>verifyPhotoReference(randomBytes(32),'fetch',fetch));
  assert.throws(()=>verifyPhotoReference(key,'fetch',fetch,ref.expires));
  assert.throws(()=>verifyPhotoReference(key,'fetch',signPhotoReference(key,'fetch',{...ref,expires:Date.now()+INSTAGRAM_PHOTO_TTL+60_000})));
});

test('Private photo storage is immutable, retry-safe, hard capped, expiring, and generation-isolated',async()=>{
  const oldOrigin=process.env.INSTAGRAM_PUBLIC_API_ORIGIN;process.env.INSTAGRAM_PUBLIC_API_ORIGIN='https://api.touchlumo.test';
  try{
    const {store,key,objects}=storageHarness(),bind=binding(),photo=await decodeInstagramPhoto(file());
    const one=await store.upload(bind,photo),again=await store.upload(bind,photo);assert.equal(one.uploadRef,again.uploadRef);assert.equal(objects.size,1);
    await assert.rejects(store.upload(bind,{...photo,inputDigest:'b'.repeat(64)}),error=>error.getStatus()===409);
    await assert.rejects(store.imageUrl({...bind,workspace:randomUUID()},one.uploadRef),/different account/);
    const url=new URL(await store.imageUrl(bind,one.uploadRef));assert.equal(url.pathname,'/v1/instagram-media/photo');assert.equal(verifyPhotoReference(key,'fetch',url.searchParams.get('ref')).request,bind.request);
    const {stream,size}=await store.download(url.searchParams.get('ref'));let bytes=Buffer.alloc(0);for await(const chunk of stream)bytes=Buffer.concat([bytes,chunk]);assert.equal(size,bytes.length);assert.deepEqual(bytes,photo.buffer);
    const results=await Promise.allSettled(Array.from({length:12},()=>store.upload({...bind,request:randomUUID()},photo)));assert.equal(objects.size,10);assert.ok(results.some(result=>result.status==='rejected'&&result.reason.getStatus()===429));
    for(const value of objects.values())value.metadata.metadata.expires=String(Date.now()-1);
    await store.sweep();assert.equal(objects.size,0);
    await assert.rejects(store.download(url.searchParams.get('ref')),/expired/);
  }finally{if(oldOrigin===undefined)delete process.env.INSTAGRAM_PUBLIC_API_ORIGIN;else process.env.INSTAGRAM_PUBLIC_API_ORIGIN=oldOrigin;}
});

test('Photo HTTP checks owner and scope before multipart, bounds uploads, and serves only signed media',async()=>{
  const oldOrigin=process.env.INSTAGRAM_PUBLIC_API_ORIGIN;process.env.INSTAGRAM_PUBLIC_API_ORIGIN='https://api.touchlumo.test';
  const {store,objects}=storageHarness(),bind=binding();let app;
  const auth={async access(_workspace,token,level){assert.equal(level,'owner');if(token!=='Bearer owner')throw new HttpException('Owner required',403);return {user:{id:randomUUID()},role:'owner'};},async content(_action,args){assert.equal(args.workspace,bind.workspace);return {authorization_id:bind.authorization,scopes:auth.scopes};},scopes:['instagram_business_content_publish']};
  class TestModule{}Module({controllers:[InstagramPhotoController,InstagramPhotoMediaController],providers:[{provide:InstagramPhotoStore,useValue:store},{provide:InstagramStore,useValue:auth},InstagramPhotoAccess,InstagramPhotoUploadLimit]})(TestModule);
  try{
    app=await NestFactory.create(TestModule,{logger:false});await app.listen(0,'127.0.0.1');const origin=await app.getUrl(),path=`${origin}/v1/instagram/${bind.workspace}/connections/${bind.connection}/photo-upload`;
    assert.equal((await fetch(path,{method:'POST',headers:{authorization:'Bearer viewer','content-type':'multipart/form-data; boundary=wrong'},body:'bad'})).status,403);
    auth.scopes=[];assert.equal((await fetch(path,{method:'POST',headers:{authorization:'Bearer owner','content-type':'multipart/form-data; boundary=wrong'},body:'bad'})).status,403);auth.scopes=['instagram_business_content_publish'];
    const post=async(buffer,type='image/jpeg')=>{const data=new FormData();data.set('requestId',bind.request);data.set('file',new Blob([buffer],{type}),'photo.jpg');return fetch(path,{method:'POST',headers:{authorization:'Bearer owner'},body:data});};
    assert.equal((await post(Buffer.from('invalid'))).status,400);const oversized=await post(Buffer.alloc(MAX_INSTAGRAM_PHOTO_BYTES+1));assert.equal(oversized.status,413,await oversized.text());assert.equal(objects.size,0);
    const uploaded=await post(jpeg);assert.equal(uploaded.status,201);const result=await uploaded.json();assert.equal(result.width,400);assert.ok(result.uploadRef);assert.equal(result.imageUrl,undefined);
    const signed=new URL(await store.imageUrl(bind,result.uploadRef));const delivered=await fetch(origin+signed.pathname+signed.search);assert.equal(delivered.status,200);assert.equal(delivered.headers.get('content-type'),'image/jpeg');assert.equal(delivered.headers.get('cache-control'),'private, no-store');assert.equal((await delivered.arrayBuffer()).byteLength,result.size);
    assert.equal((await fetch(`${origin}/v1/instagram-media/photo?ref=${result.uploadRef}`)).status,400);
    assert.equal((await fetch(`${origin}/v1/instagram-media/photo?ref=not-signed`)).status,400);
  }finally{if(app)await app.close();if(oldOrigin===undefined)delete process.env.INSTAGRAM_PUBLIC_API_ORIGIN;else process.env.INSTAGRAM_PUBLIC_API_ORIGIN=oldOrigin;}
});

test('Uploaded photos prepare through the existing operation flow without publishing or exposing fetch credentials',async()=>{
  const oldOrigin=process.env.INSTAGRAM_PUBLIC_API_ORIGIN;process.env.INSTAGRAM_PUBLIC_API_ORIGIN='https://api.touchlumo.test';
  try{
    const {store}=storageHarness(),bind=binding(),upload=await store.upload(bind,await decodeInstagramPhoto(file())),calls=[],operations=new Map();
    const controller=new InstagramContentController({async content(action){assert.equal(action,'context');return {};}},{async graph(path,_token,method,details){calls.push({path,method,details});return {id:'18000000000000001'};}},store);
    controller.context=async()=>({workspace:bind.workspace,connection:bind.connection,authorization_id:bind.authorization,user:randomUUID(),account_id:'17840000000000001',token:'unit-test-token',scopes:['instagram_business_content_publish'],role:'owner'});
    controller.reserve=async(_ctx,request,kind,details)=>{if(operations.has(request))return {created:false,operation:operations.get(request)};operations.set(request,{id:request,kind,details,status:'preparing',updated_at:new Date().toISOString()});return {created:true};};
    controller.finish=async(_ctx,request,status,extra)=>{const op={...operations.get(request),status,...extra};operations.set(request,op);return op;};
    const body={requestId:bind.request,uploadRef:upload.uploadRef,caption:'Test photo',altText:'A green square'};
    const prepared=await controller.preparePhoto(bind.workspace,bind.connection,body,'owner');assert.equal(prepared.status,'processing');assert.equal(calls.length,1);assert.equal(calls[0].path,'/17840000000000001/media');assert.ok(calls[0].details.image_url.includes('/v1/instagram-media/photo?ref='));assert.equal(prepared.details.image_url,undefined);
    await controller.preparePhoto(bind.workspace,bind.connection,body,'owner');assert.equal(calls.length,1);
    await assert.rejects(controller.preparePhoto(bind.workspace,bind.connection,{...body,imageUrl:'https://photos.example.net/photo.jpg'},'owner'),/one photo source/);
    await assert.rejects(controller.preparePhoto(bind.workspace,bind.connection,{...body,requestId:randomUUID()},'owner'),/different account/);assert.equal(calls.length,1);
  }finally{if(oldOrigin===undefined)delete process.env.INSTAGRAM_PUBLIC_API_ORIGIN;else process.env.INSTAGRAM_PUBLIC_API_ORIGIN=oldOrigin;}
});
