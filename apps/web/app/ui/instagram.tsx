'use client';
import {useCallback,useEffect,useRef,useState} from 'react';
import {api} from '../lib/client';
import {authorizeMeta} from '../lib/meta-authorization';
import {useI18n} from './language';
import {InstagramContent} from './instagram-content';
import {initials} from '../lib/data';
import Icon from './symbol';
import styles from './instagram-workspace.module.css';

type Connection={id:string;display_name:string;status:string;messagingStatus?:string;contentConnected?:boolean};
export type InstagramConfig={enabled:boolean;messagingEnabled?:boolean;contentEnabled?:boolean;role:string;connections:Connection[]};
type Selection={id:string;accounts:{id:string;username:string}[];expiresAt:number};
type Purpose='messaging'|'content';
export function InstagramConnections({workspace,refresh,onConfig}:{workspace:string;refresh:()=>Promise<void>;onConfig?:(config:InstagramConfig)=>void}){
  const {t}=useI18n();
  const [config,setConfig]=useState<InstagramConfig|null>(null),[notice,setNotice]=useState(''),[success,setSuccess]=useState(false),[busy,setBusy]=useState<Purpose|'selection'|'disconnect'|null>(null);
  const [selection,setSelection]=useState<Selection|null>(null),[selected,setSelected]=useState('');
  const [awaitingMessaging,setAwaitingMessaging]=useState(false);
  const alive=useRef(true),inFlight=useRef(false),cancel=useRef<(()=>void)|null>(null);
  const base=`/instagram/${workspace}`;
  const load=useCallback(async()=>{try{const value=await api(`${base}/configuration`);if(alive.current){setConfig(value);onConfig?.(value);}}catch(error){if(alive.current)setNotice((error as Error).message);}},[base,onConfig]);
  useEffect(()=>{alive.current=true;const timer=setTimeout(()=>void load(),0);return()=>{alive.current=false;clearTimeout(timer);cancel.current?.();};},[load]);
  async function connect(purpose:Purpose){
    if(inFlight.current)return;
    inFlight.current=true;
    const popup=window.open('about:blank',`touchlumo-instagram-${purpose}`,'width=620,height=760');
    const closePopup=()=>{try{popup?.close();}catch{/* A provider can sever the window reference. */}};
    setSuccess(false);
    if(!popup){inFlight.current=false;setNotice('Allow pop-ups for Touchlumo to connect Instagram.');return;}
    setBusy(purpose);setNotice('');setSelection(null);setSelected('');
    try{
      const prefix=purpose==='messaging'?`${base}/unified`:base;
      const signup=await api(`${prefix}/signup`,'POST');
      if(!alive.current){closePopup();return;}
      const controller = new AbortController();
      cancel.current = () => controller.abort();
      if (purpose === 'messaging') setAwaitingMessaging(true);
      const flow = purpose === 'messaging' ? 'instagram' : 'instagram-content';
      const code = await authorizeMeta(popup, flow, signup, controller.signal).finally(() => {
        cancel.current = null;
        if (alive.current) setAwaitingMessaging(false);
      });
      if(!alive.current)return;
      const result=await api(`${prefix}/connect`,'POST',{state:signup.state,code});
      if(!alive.current)return;
      if(purpose==='messaging'){
        if(typeof result.selectionId!=='string'||!result.selectionId||result.selectionId.length>200||!Array.isArray(result.accounts)||result.accounts.length>1000||result.accounts.some((account:{id?:unknown;username?:unknown})=>typeof account.id!=='string'||!/^\d{5,40}$/.test(account.id)||typeof account.username!=='string'||!account.username||account.username.length>300))throw new Error('Instagram could not provide your account choices. Please try again.');
        if(!result.accounts.length)throw new Error('No professional Instagram accounts were shared. Try again and choose an account you manage.');
        const seconds=typeof result.expiresIn==='number'&&Number.isFinite(result.expiresIn)?Math.min(600,result.expiresIn):600;
        if(seconds<=0)throw new Error('The connection attempt expired. Please start again.');
        setSelection({id:result.selectionId,accounts:result.accounts,expiresAt:Date.now()+seconds*1000});
      }else{setSuccess(true);setNotice('Instagram posts and insights connected.');await Promise.all([load(),refresh()]);}
    }catch(error){closePopup();if(alive.current)setNotice((error as Error).message);}finally{inFlight.current=false;if(alive.current)setBusy(null);}
  }
  async function chooseAccount(){
    if(inFlight.current||!selection||!selection.accounts.some(account=>account.id===selected))return;
    if(selection.expiresAt<=Date.now()){setSelection(null);setSelected('');setSuccess(false);setNotice('The account selection expired. Please connect Instagram again.');return;}
    inFlight.current=true;setBusy('selection');setNotice('');setSuccess(false);
    try{
      await api(`${base}/unified/select`,'POST',{selectionId:selection.id,accountId:selected});
      if(!alive.current)return;
      setSelection(null);setSelected('');setSuccess(true);setNotice('Instagram messaging connected.');await Promise.all([load(),refresh()]);
    }catch(error){if(alive.current)setNotice((error as Error).message);}finally{inFlight.current=false;if(alive.current)setBusy(null);}
  }
  const owner=config?.role==='owner';
  const connected=config?.connections.some(connection=>connection.messagingStatus==='connected');
  const reconnect=config?.connections.some(connection=>connection.messagingStatus==='reauthorize');
  const contentConnections=config?.connections.filter(connection=>connection.contentConnected).map(connection=>({...connection,status:'connected'}))||[];
  return <section className={styles.card} aria-label={t('Instagram connections')}>
    <div className={styles.cardHeader}><span className={styles.brand}><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="5"/><circle cx="12" cy="12" r="4"/><circle cx="17.5" cy="6.5" r=".8" fill="currentColor"/></svg></span><div><h2>Instagram</h2><p>{t('Manage conversations, posts and insights from your professional account.')}</p></div></div>
    {notice&&<p className={styles.notice} data-tone={success?'success':undefined} role="status">{t(notice)}</p>}
    {awaitingMessaging&&<div className={styles.connectFooter}><p>{t('Complete sign-in in the Instagram window, then return here to choose your account.')}</p><button className="button secondary" onClick={()=>cancel.current?.()}>{t('Cancel connection')}</button></div>}
    {!config?<p className={styles.readOnly}>{t('Loading Instagram setup...')}</p>:<>
      {config.connections.map(connection=><div className={styles.account} key={connection.id}><span className={styles.avatar}>{initials(connection.display_name)}</span><div className={styles.accountDetails}><strong>@{connection.display_name}</strong><small>{t('Instagram professional account')}</small><div className={styles.accountCapabilities}><span className={styles.badge+' '+(connection.messagingStatus==='connected'?'':styles.pending)}>{t(connection.messagingStatus==='connected'?'Messages connected':connection.messagingStatus==='reauthorize'?'Reconnect messages':'Messages not connected')}</span><span className={styles.badge+' '+(connection.contentConnected?'':styles.pending)}>{t(connection.contentConnected?'Posts and insights enabled':'Posts and insights not enabled')}</span></div></div>{owner&&connection.status!=='disconnected'&&<button className={styles.disconnect} disabled={Boolean(busy)} onClick={async()=>{
        if(inFlight.current)return;
        if(!confirm(t('Disconnect this Instagram account? Saved conversations will be retained.')))return;
        inFlight.current=true;setBusy('disconnect');setSuccess(false);try{await api(base+'/connections/'+connection.id,'DELETE');if(!alive.current)return;await Promise.all([load(),refresh()]);setSuccess(true);setNotice('Instagram disconnected.');}catch(error){if(alive.current)setNotice((error as Error).message);}finally{inFlight.current=false;if(alive.current)setBusy(null);}
      }}>{t('Disconnect')}</button>}</div>)}
      {selection&&owner?<form className={styles.accountSelection} onSubmit={event=>{event.preventDefault();void chooseAccount();}}><h3>{t('Choose your Instagram account')}</h3><p>{t('Select the account this workspace will use for customer messages.')}</p><label htmlFor={`instagram-choice-${workspace}`}>{t('Account for this workspace')}</label><select id={`instagram-choice-${workspace}`} value={selected} disabled={Boolean(busy)} onChange={event=>setSelected(event.target.value)}><option value="">{t('Choose an account')}</option>{selection.accounts.map(account=><option key={account.id} value={account.id}>@{account.username}</option>)}</select><div className={styles.selectionActions}><button className="button primary" type="submit" disabled={Boolean(busy)||!selected}>{t(busy==='selection'?'Connecting account...':'Connect selected account')}</button><button className="button secondary" type="button" disabled={Boolean(busy)} onClick={()=>{setSelection(null);setSelected('');setNotice('No Instagram account was added.');}}>{t('Cancel')}</button></div></form>:!config.messagingEnabled?<p className={styles.notice}>{t('Instagram messaging connections are being prepared. Please try again later.')}</p>:owner?<div className={styles.connectFooter}><button className={'button '+(connected&&!reconnect?'secondary':'primary')} disabled={Boolean(busy)} onClick={()=>void connect('messaging')}><Icon name={connected&&!reconnect?'plus':'channels'} size={16}/>{t(busy==='messaging'?'Connecting with Instagram...':reconnect?'Reconnect Instagram':connected?'Add Instagram account':'Connect Instagram')}</button><p>{t(connected?'Choose another account, or reconnect an existing account if its message access expires.':'Choose the professional account your team uses with customers. Only this workspace will have access to its messages.')}</p></div>:<p className={styles.readOnly}>{t('Ask your workspace owner to connect Instagram. Members can reply; viewers can read conversations.')}</p>}
      {owner&&config.contentEnabled&&!selection&&<div className={styles.contentAccess}><div><h3>{t('Posts and insights')}</h3><p>{t('Enable content access to browse posts, manage comments, publish photos and view insights.')}</p></div><button className="button secondary" disabled={Boolean(busy)} onClick={()=>void connect('content')}>{t(busy==='content'?'Connecting content access...':'Enable posts and insights')}</button></div>}
      {config.contentEnabled&&<InstagramContent workspace={workspace} role={config.role} connections={contentConnections}/>}
    </>}
  </section>;
}
