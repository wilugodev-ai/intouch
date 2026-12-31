'use client';
import {useCallback,useEffect,useRef,useState,type ReactNode} from 'react';
import {api,apiFile} from '../lib/client';
import {useI18n} from './language';
import styles from './instagram-content.module.css';

type Connection={id:string;display_name:string;status:string};
type Media={id:string;caption:string;media_type:string;timestamp:string;permalink:string|null;reference:string};
type Comment={id:string;text:string;hidden:boolean;timestamp:string;reference:string};
type Operation={id:string;kind:string;status:string;provider_id?:string;created_at:string;details:{image_url?:string;caption?:string;alt_text?:string;text?:string;hidden?:boolean}};
type Insights={since:string;until:string;rows:{name:string;value:number|null}[]};
type Tab='Posts and comments'|'Publish a photo'|'Insights'|'Activity';
type ContentIconName='posts'|'photo'|'insights'|'activity'|'upload'|'check'|'arrow'|'external';
const tabs: {name:Tab;icon:ContentIconName}[]=[{name:'Posts and comments',icon:'posts'},{name:'Publish a photo',icon:'photo'},{name:'Insights',icon:'insights'},{name:'Activity',icon:'activity'}];
const statuses:Record<string,string>={reserved:'Preparing',processing:'Preparing',ready:'Ready to publish',publishing:'Publishing',completed:'Completed',failed:'Failed',unknown:'Needs checking'};
function ContentIcon({name,size=19}:{name:ContentIconName;size?:number}){
  const shapes:Record<ContentIconName,ReactNode>={posts:<><rect x="4" y="4" width="16" height="16" rx="3"/><path d="M4 10h16M10 10v10"/></>,photo:<><rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="8" cy="9" r="1.5"/><path d="m4 17 5-5 4 4 3-3 5 5"/></>,insights:<><path d="M4 19V5M4 19h17M8 15l4-5 4 2 4-6"/></>,activity:<><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></>,upload:<><path d="M12 16V3m-4 4 4-4 4 4M4 15v5h16v-5"/></>,check:<path d="m5 12 4 4L19 6"/>,arrow:<path d="M5 12h14m-5-5 5 5-5 5"/>,external:<><path d="M14 4h6v6m0-6-10 10M10 4H4v16h16v-6"/></>};
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{shapes[name]}</svg>;
}
function EmptyState({icon,title,children}:{icon:ContentIconName;title:string;children:ReactNode}){return <div className={styles.empty}><span className={styles.emptyIcon}><ContentIcon name={icon} size={25}/></span><h4>{title}</h4><div>{children}</div></div>;}
function httpsImage(value:string){try{const url=new URL(value);return url.protocol==='https:'&&!url.username&&!url.password;}catch{return false;}}

export function InstagramContent({workspace,role,connections}:{workspace:string;role:string;connections:Connection[]}){
  const {t}=useI18n(),[selected,setSelected]=useState('');
  const available=connections.filter(value=>value.status==='connected'),account=available.find(value=>value.id===selected)||available[0];
  return <section className={styles.tools} aria-label={t('Instagram content tools')}>
    <div className={styles.toolsHeader}><div><span className={styles.eyebrow}>{t('YOUR INSTAGRAM PRESENCE')}</span><h3>{t('Instagram content tools')}</h3><p>{t('Create, connect and understand your audience.')}</p></div>
      {account&&<label className={styles.accountPicker}>{t('Instagram account')}<select aria-label={t('Instagram account')} value={account.id} onChange={event=>setSelected(event.target.value)}>{available.map(value=><option key={value.id} value={value.id}>@{value.display_name}</option>)}</select></label>}
    </div>
    {!account?<EmptyState icon="posts" title={t('Bring your Instagram content together')}><p>{t('Connect an Instagram account above to browse posts, manage comments, publish photos and view insights.')}</p></EmptyState>:<>
      <AccountTools key={`${workspace}:${account.id}`} workspace={workspace} account={account} role={role}/>
    </>}
  </section>;
}
function AccountTools({workspace,account,role}:{workspace:string;account:Connection;role:string}){
  const {t,date,number}=useI18n(),base=`/instagram/${workspace}/connections/${account.id}`;
  const [tab,setTab]=useState<Tab>('Posts and comments'),[scopes,setScopes]=useState<string[]|null>(null),[notice,setNotice]=useState(''),[busy,setBusy]=useState(false);
  const [media,setMedia]=useState<Media[]>([]),[next,setNext]=useState<string|null>(null),[loaded,setLoaded]=useState(false);
  const [post,setPost]=useState<Media|null>(null),[comments,setComments]=useState<Comment[]>([]),[commentNext,setCommentNext]=useState<string|null>(null);
  const [reply,setReply]=useState<Record<string,string>>({}),[operations,setOperations]=useState<Operation[]>([]),[insights,setInsights]=useState<Insights|null>(null),[days,setDays]=useState('7');
  const [photo,setPhoto]=useState({imageUrl:'',caption:'',altText:''}),[preview,setPreview]=useState(''),[photoLoaded,setPhotoLoaded]=useState(false),[review,setReview]=useState<Operation|null>(null);
  const [file,setFile]=useState<File|null>(null),[fileKey,setFileKey]=useState(''),[dragging,setDragging]=useState(false),[dimensions,setDimensions]=useState(''),[activityLoaded,setActivityLoaded]=useState(false);
  const fileInput=useRef<HTMLInputElement>(null),localPreview=useRef(''),selection=useRef(0);
  const alive=useRef(true),inFlight=useRef(false),requests=useRef(new Map<string,string>());
  const owner=role==='owner',writer=role!=='viewer',has=(permission:string)=>scopes?.includes('instagram_business_'+permission);
  useEffect(()=>{alive.current=true;api(`${base}/content-access`).then(value=>{if(alive.current)setScopes(value.scopes);}).catch(error=>{if(alive.current){setNotice(error.message);setScopes([]);}});return()=>{alive.current=false;};},[base]);
  useEffect(()=>()=>{selection.current++;if(localPreview.current)URL.revokeObjectURL(localPreview.current);},[]);
  const refreshActivity=useCallback(async()=>{const result=await api(`${base}/operations`);if(alive.current){setOperations(result.rows);setActivityLoaded(true);}},[base]);
  async function run(action:()=>Promise<void>){if(inFlight.current)return;inFlight.current=true;setBusy(true);setNotice('');try{await action();}catch(error){if(alive.current)setNotice((error as Error).message);}finally{inFlight.current=false;if(alive.current)setBusy(false);}}
  function requestId(key:string){let id=requests.current.get(key);if(!id){id=crypto.randomUUID();requests.current.set(key,id);}return id;}
  async function loadPosts(after=''){const result=await api(`${base}/media${after?'?after='+encodeURIComponent(after):''}`);if(!alive.current)return;setMedia(current=>after?[...current,...result.rows]:result.rows);setNext(result.next);setLoaded(true);if(!after){setPost(null);setComments([]);}}
  async function loadComments(item:Media,after=''){const result=await api(`${base}/media/${item.id}/comments?reference=${encodeURIComponent(item.reference)}${after?'&after='+encodeURIComponent(after):''}`);if(!alive.current)return;setPost(item);setComments(current=>after?[...current,...result.rows]:result.rows);setCommentNext(result.next);}
  function report(operation:Operation){
    if(operation.status==='completed')setNotice(operation.kind==='photo'?'Photo published on Instagram.':operation.kind==='reply'?'Reply published on Instagram.':'Comment visibility updated.');
    else if(operation.status==='failed')setNotice('Instagram rejected this action. Check the account and content before creating a new action.');
    else if(operation.status==='unknown')setNotice('The result is uncertain. Check Instagram before creating another action; this request will not be sent again.');
    else setNotice('The action is still processing. Check Activity for its status.');
  }
  async function actOnComment(item:Comment,kind:'reply'|'visibility'){
    const text=(reply[item.id]||'').trim(),hidden=!item.hidden;
    if(!confirm(t(kind==='reply'?'Publish this reply publicly on Instagram?':hidden?'Hide this comment on Instagram?':'Make this comment visible on Instagram?')))return;
    await run(async()=>{
      const key=JSON.stringify({comment:item.id,kind,text:kind==='reply'?text:undefined,hidden:kind==='visibility'?hidden:undefined});
      const result=await api(`${base}/comments/${item.id}/actions`,'POST',{requestId:requestId(key),reference:item.reference,kind,...(kind==='reply'?{text}:{hidden})});if(!alive.current)return;report(result);
      if(result.status==='completed'){requests.current.delete(key);if(kind==='reply')setReply(current=>({...current,[item.id]:''}));else setComments(current=>current.map(value=>value.id===item.id?{...value,hidden}:value));}
      await refreshActivity();
    });
  }
  async function preparePhoto(){
    if(!photoLoaded||(!file&&preview!==photo.imageUrl))return;
    await run(async()=>{
      const id=requestId(JSON.stringify({...photo,fileKey}));
      let result:Operation;
      if(file){
        const form=new FormData();form.append('file',file);form.append('requestId',id);
        const upload=await (await apiFile(`${base}/photo-upload`,{method:'POST',body:form})).json();
        if(!alive.current)return;
        result=await api(`${base}/photos`,'POST',{requestId:id,uploadRef:upload.uploadRef,caption:photo.caption,altText:photo.altText});
      }else result=await api(`${base}/photos`,'POST',{...photo,requestId:id});
      if(!alive.current)return;setReview(result);await refreshActivity();if(result.status==='processing')setNotice('Photo sent to Instagram for preparation. Check readiness, then review and publish.');else if(result.status==='ready')setNotice('Your photo is ready. Review it before publishing.');else report(result);
    });
  }
  function releasePreview(){if(localPreview.current){URL.revokeObjectURL(localPreview.current);localPreview.current='';}setPreview('');setPhotoLoaded(false);setDimensions('');}
  async function chooseFile(value:File|undefined){
    if(!value||busy||review)return;
    const ticket=++selection.current;setNotice('');releasePreview();setFile(null);setPhoto(current=>({...current,imageUrl:''}));
    if(value.size===0||value.size>8*1024*1024){setNotice('Choose a JPEG photo up to 8 MB.');return;}
    let bytes:Uint8Array;
    try{bytes=new Uint8Array(await value.slice(0,3).arrayBuffer());}catch{if(alive.current&&ticket===selection.current)setNotice('This photo could not be opened. Choose another file.');return;}
    if(!alive.current||ticket!==selection.current)return;
    if((value.type&&value.type!=='image/jpeg')||bytes[0]!==255||bytes[1]!==216||bytes[2]!==255){setNotice('Choose a JPEG photo. Other image formats are not supported.');return;}
    const url=URL.createObjectURL(value);localPreview.current=url;setFile(value);setFileKey(crypto.randomUUID());setPreview(url);
  }
  function resetPhoto(){selection.current++;requests.current.delete(JSON.stringify({...photo,fileKey}));releasePreview();setFile(null);setFileKey('');setReview(null);setPhoto({imageUrl:'',caption:'',altText:''});setNotice('');if(fileInput.current)fileInput.current.value='';}
  async function checkPhoto(item:Operation){await run(async()=>{const result=await api(`${base}/operations/${item.id}/check`,'POST',{});if(!alive.current)return;setReview(result);await refreshActivity();setNotice(result.status==='ready'?'Your photo is ready. Review it before publishing.':result.status==='processing'?'Instagram is still preparing the photo. Check again shortly.':'Photo preparation could not finish. Check Activity.');});}
  async function publish(item:Operation){
    if(!confirm(t('Publish this photo and caption now to @{account}?',{account:account.display_name})))return;
    await run(async()=>{const result=await api(`${base}/operations/${item.id}/publish`,'POST',{confirm:true});if(!alive.current)return;setReview(result);report(result);await refreshActivity();});
  }
  function chooseTab(value:Tab){setTab(value);setNotice('');if(value==='Activity')void run(refreshActivity);}
  const locked=busy||Boolean(review),currentStep=review?2:photoLoaded?1:0;
  return <div className={styles.account}>
    <div className={styles.tabs} role="group" aria-label={t('Instagram tools')}>
      {tabs.map(item=><button key={item.name} className={styles.tab} aria-pressed={tab===item.name} onClick={()=>chooseTab(item.name)} disabled={busy}><ContentIcon name={item.icon}/><span>{t(item.name)}</span></button>)}
    </div>
    {notice&&<p role="status" className={styles.notice}>{t(notice)}</p>}
    {scopes===null?<p className={styles.loading} role="status">{t('Checking account permissions...')}</p>:<div className={styles.tabContent} aria-busy={busy}>
      {tab==='Posts and comments'&&<>
        <div className={styles.heading}><div><h4>{t('Posts from @{account}',{account:account.display_name})}</h4><p>{t('Your published content and the conversations around it.')}</p></div><button className="button secondary" disabled={busy} onClick={()=>void run(()=>loadPosts())}>{t(loaded?'Refresh posts':'Load posts')}</button></div>
        {!media.length&&<EmptyState icon="posts" title={t(loaded?'No posts to show':'Your content starts here')}><p>{t(loaded?'No posts were returned for this account.':'Load your Instagram posts to browse captions and respond to comments in one place.')}</p></EmptyState>}
        {Boolean(media.length)&&<div className={styles.posts}>{media.map(item=><article key={item.id} className={styles.postCard}>
          <div className={styles.postMeta}><span className={styles.postIcon}><ContentIcon name="photo"/></span><div><strong>{t(({IMAGE:'Photo',VIDEO:'Video',CAROUSEL_ALBUM:'Carousel'} as Record<string,string>)[item.media_type]||'Post')}</strong><small>{item.timestamp?date(item.timestamp):''}</small></div></div>
          <p className={styles.postCaption}>{item.caption||t('Untitled post')}</p>
          <div className={styles.postActions}><button className="button secondary" disabled={busy||!has('manage_comments')} onClick={()=>void run(()=>loadComments(item))}>{t('View comments')}</button>{item.permalink&&<a href={item.permalink} target="_blank" rel="noopener noreferrer">{t('View on Instagram')}<ContentIcon name="external" size={14}/></a>}</div>
        </article>)}</div>}
        {next&&<button className="button secondary" disabled={busy} onClick={()=>void run(()=>loadPosts(next))}>{t('Load more posts')}</button>}
        {!has('manage_comments')&&<p className={styles.hint}>{t('Ask the owner to reconnect Instagram with comment access.')}</p>}
        {post&&<section className={styles.comments} aria-label={t('Post comments')}><div className={styles.heading}><h4>{t('Comments')}</h4><span className={styles.badge}>{number(comments.length)}</span></div><p className={styles.excerpt}>{post.caption||t('Untitled post')}</p>
          {!comments.length&&<p className={styles.hint}>{t('No comments were returned for this post.')}</p>}
          {comments.map(item=><article key={item.id} className={styles.comment}><div className={styles.heading}><small>{item.timestamp?date(item.timestamp):''}</small>{item.hidden&&<strong className={styles.badge}>{t('Hidden')}</strong>}</div><p>{item.text}</p>{writer&&has('manage_comments')&&<><label>{t('Public reply')}<textarea aria-label={t('Reply to comment {id}',{id:item.id})} maxLength={1000} value={reply[item.id]||''} onChange={event=>setReply({...reply,[item.id]:event.target.value})} disabled={busy}/></label><div className={styles.actions}><button className="button secondary" disabled={busy||!(reply[item.id]||'').trim()} onClick={()=>void actOnComment(item,'reply')}>{t('Publish reply')}</button><button className="text-button" disabled={busy} onClick={()=>void actOnComment(item,'visibility')}>{t(item.hidden?'Unhide comment':'Hide comment')}</button></div></>}</article>)}
          {commentNext&&<button className="button secondary" disabled={busy} onClick={()=>void run(()=>loadComments(post,commentNext))}>{t('Load more comments')}</button>}
        </section>}
      </>}
      {tab==='Insights'&&<section><div className={styles.heading}><div><h4>{t('Account insights')}</h4><p>{t('See how people discover and engage with your content.')}</p></div><div className={styles.insightControls}><label className={styles.period}>{t('Period')}<select value={days} onChange={event=>{setDays(event.target.value);setInsights(null);}} disabled={busy}><option value="7">{t('Last 7 complete days')}</option><option value="30">{t('Last 30 complete days')}</option></select></label><button className="button secondary" disabled={busy||!has('manage_insights')} onClick={()=>void run(async()=>{const result=await api(`${base}/insights?days=${days}`);if(alive.current)setInsights(result);})}>{t('Load insights')}</button></div></div>
        {!has('manage_insights')?<p className={styles.hint}>{t('Ask the owner to reconnect Instagram with insights access.')}</p>:!insights&&<EmptyState icon="insights" title={t('A clearer view of your audience')}><p>{t('Choose a period and load your latest available Instagram insights.')}</p></EmptyState>}
        {insights&&<><p className={styles.dateRange}>{date(insights.since)} – {date(insights.until)} <span>UTC</span></p><div className={styles.metrics}>{insights.rows.map(item=><article key={item.name} className={styles.metric}><span>{t(({views:'Views',reach:'Accounts reached',total_interactions:'Interactions'} as Record<string,string>)[item.name]||item.name)}</span><strong className={item.value===null?styles.unavailable:undefined}>{item.value===null?t('Unavailable'):number(item.value)}</strong><small>{t(item.value===null?'Instagram has not provided this metric.':'Reported by Instagram')}</small></article>)}</div></>}
        <p className={styles.footnote}>{t('Meta may delay insights by up to 48 hours. Unavailable metrics are shown separately from zero.')}</p>
      </section>}
      {tab==='Publish a photo'&&<section><div className={styles.heading}><div><h4>{t('Publish a photo to @{account}',{account:account.display_name})}</h4><p>{t('Give your next post a thoughtful finishing touch.')}</p></div></div>
        {!owner?<p className={styles.hint}>{t('Only the workspace owner can publish photos.')}</p>:!has('content_publish')?<p className={styles.hint}>{t('Reconnect Instagram with publishing access to continue.')}</p>:<>
          <ol className={styles.steps} aria-label={t('Publishing steps')}>{['Select your photo','Prepare your post','Review and publish'].map((label,index)=><li key={label} aria-current={currentStep===index?'step':undefined} data-complete={index<currentStep}><span>{index<currentStep?<ContentIcon name="check" size={14}/>:index+1}</span>{t(label)}</li>)}</ol>
          <div className={styles.publisher}>
            <div className={styles.photoColumn}>
              <div className={styles.dropzone} data-dragging={dragging} data-preview={Boolean(preview)} onDragOver={event=>{event.preventDefault();if(!locked)setDragging(true);}} onDragLeave={()=>setDragging(false)} onDrop={event=>{event.preventDefault();setDragging(false);if(!locked)void chooseFile(event.dataTransfer.files[0]);}}>
                {preview?<div className={styles.preview}>
                  {/* Blob previews stay on this device. URL previews load only after an explicit Preview click. */}
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img key={preview} src={preview} alt={photo.altText||t('Photo preview')} referrerPolicy="no-referrer" onLoad={event=>{const image=event.currentTarget,ratio=image.naturalWidth/image.naturalHeight,valid=ratio>=0.8&&ratio<=1.91;setPhotoLoaded(valid);setDimensions(`${image.naturalWidth} × ${image.naturalHeight}`);if(!valid)setNotice('Choose a photo with an aspect ratio between 4:5 and 1.91:1.');}} onError={()=>{setPhotoLoaded(false);setNotice(file?'This JPEG could not be opened. Choose another photo.':'The photo could not load. Check that its URL is public.');}}/>
                </div>:<div className={styles.dropContent}><span className={styles.uploadIcon}><ContentIcon name="upload" size={28}/></span><h5>{t('Make your next impression')}</h5><p>{t('Drop a photo here, or choose one from your computer.')}</p></div>}
                <div className={styles.photoChoice}><button className="button secondary" disabled={locked} onClick={()=>fileInput.current?.click()}><ContentIcon name="photo" size={17}/>{t(preview?'Choose another photo':'Choose photo')}</button><small>{t('JPEG · Up to 8 MB · 4:5 to 1.91:1')}</small></div>
                <input ref={fileInput} type="file" accept="image/jpeg,.jpg,.jpeg" aria-label={t('Choose photo from computer')} className={styles.visuallyHidden} disabled={locked} onChange={event=>{void chooseFile(event.target.files?.[0]);event.target.value='';}}/>
              </div>
              {preview&&<div className={styles.fileMeta}><span title={file?.name}>{file?.name||t('Photo from URL')}</span><small>{dimensions}{file?` · ${(file.size/(1024*1024)).toFixed(1)} MB`:''}</small></div>}
              <details className={styles.urlFallback}><summary>{t('Use an image URL instead')}</summary><label>{t('Public photo URL')}<input type="url" placeholder="https://…" value={photo.imageUrl} onChange={event=>{selection.current++;releasePreview();setFile(null);setFileKey('');setPhoto({...photo,imageUrl:event.target.value});}} disabled={locked}/></label><button className="button secondary" disabled={locked||!httpsImage(photo.imageUrl)} onClick={()=>{releasePreview();setPreview(photo.imageUrl);}}>{t('Preview photo')}</button></details>
            </div>
            <div className={styles.captionColumn}>
              <div className={styles.postAccount}><span className={styles.accountAvatar}><ContentIcon name="photo"/></span><div><strong>@{account.display_name}</strong><small>{t('Instagram photo post')}</small></div></div>
              <label>{t('Caption')}<textarea className={styles.caption} maxLength={2200} placeholder={t('Tell the story behind your photo…')} value={photo.caption} onChange={event=>setPhoto({...photo,caption:event.target.value})} disabled={locked}/></label><div className={styles.counter}>{number(photo.caption.length)} / {number(2200)}</div>
              <label>{t('Alternative text')}<span className={styles.optional}>{t('Optional')}</span><input maxLength={1000} placeholder={t('Describe the photo for people using screen readers')} value={photo.altText} onChange={event=>setPhoto({...photo,altText:event.target.value})} disabled={locked}/></label>
              <p className={styles.hint}>{t('A short description makes your post more accessible.')}</p>
              <div className={styles.prepareActions}>{!review&&<button className="button primary" disabled={busy||!photoLoaded||(!file&&preview!==photo.imageUrl)} onClick={()=>void preparePhoto()}>{t(busy?'Preparing…':'Prepare photo')}<ContentIcon name="arrow" size={17}/></button>}{(preview||review)&&<button className="text-button" disabled={busy} onClick={resetPhoto}>{t(review?'Start another photo':'Clear photo')}</button>}</div>
              <p className={styles.footnote}>{t(file?'Your photo stays on this device until you select Prepare photo. Preparation uploads it for Instagram; publishing needs your final confirmation.':'Preparation shares the photo URL and caption with Instagram. You will review and confirm before anything is published.')}</p>
            </div>
          </div>
          {review&&<article className={styles.reviewCard} aria-label={t('Review photo before publishing')}><div><span className={styles.eyebrow}>{t('PHOTO STATUS')}</span><h4>{t(statuses[review.status]||review.status)}</h4><p>{review.details.caption||t('No caption')}</p><small>{t('Publishing to @{account}',{account:account.display_name})}</small></div><div className={styles.actions}>{review.status==='processing'&&<button className="button secondary" disabled={busy} onClick={()=>void checkPhoto(review)}>{t('Check photo readiness')}</button>}{review.status==='ready'&&<button className="button primary" disabled={busy} onClick={()=>void publish(review)}>{t('Publish now')}<ContentIcon name="arrow" size={17}/></button>}</div></article>}
        </>}
      </section>}
      {tab==='Activity'&&<section><div className={styles.heading}><div><h4>{t('Recent content actions')}</h4><p>{t('Follow your published posts, replies and comment updates.')}</p></div><button className="button secondary" disabled={busy} onClick={()=>void run(refreshActivity)}>{t('Refresh activity')}</button></div>
        {!activityLoaded?<p className={styles.loading}>{t('Loading activity…')}</p>:!operations.length&&<EmptyState icon="activity" title={t('Your activity will appear here')}><p>{t('No content actions have been recorded.')}</p></EmptyState>}
        <div className={styles.activityList}>{operations.map(item=><article key={item.id} className={styles.activityRow}><span className={styles.activityIcon}><ContentIcon name={item.kind==='photo'?'photo':'activity'}/></span><div className={styles.activityBody}><div className={styles.activityTitle}><strong>{t(item.kind==='photo'?'Photo':item.kind==='reply'?'Comment reply':'Comment visibility')}</strong><span className={styles.badge} data-status={item.status}>{t(statuses[item.status]||item.status)}</span></div><small>{date(item.created_at)}</small>{(item.details.caption||item.details.text)&&<p>{item.details.caption||item.details.text}</p>}{item.kind==='photo'&&item.details.image_url&&<a href={item.details.image_url} target="_blank" rel="noopener noreferrer">{t('Review source photo')}<ContentIcon name="external" size={14}/></a>}{item.status==='unknown'&&<p className={styles.hint}>{t('Check Instagram before trying another action. This request will not be sent again.')}</p>}{owner&&has('content_publish')&&item.kind==='photo'&&<div className={styles.actions}>{item.status==='processing'&&<button className="button secondary" disabled={busy} onClick={()=>void checkPhoto(item)}>{t('Check photo readiness')}</button>}{item.status==='ready'&&<button className="button primary" disabled={busy} onClick={()=>void publish(item)}>{t('Publish now')}</button>}</div>}</div></article>)}</div>
      </section>}
    </div>}
  </div>;
}
