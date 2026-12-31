'use client';

import {useRef, useState} from 'react';
import {useI18n} from './language';
import Icon from './symbol';
import styles from './social-photo.module.css';

type Account = {id: string; display_name: string};
type Props = {
  workspace: string;
  api: typeof import('../lib/client').api;
  facebook: Account[];
  instagram: Account[];
};
type Network = 'facebook' | 'instagram';
type Status = 'preparing' | 'ready' | 'publishing' | 'completed' | 'failed' | 'unknown';
type Target = {network: Network; account: Account; requestId: string; status: Status};
type Operation = {id: string; kind: string; status: string};
type Stage = 'edit' | 'prepared' | 'review' | 'sent';

// Match the API's public URL policy before even sending a preview request.
function photoUrl(value: string) {
  try {
    const url = new URL(value);
    const host = url.hostname;
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash ||
        url.href.length > 2048 || !host.includes('.') || host.endsWith('.') ||
        /^[\d.]+$/.test(host) || host.includes(':') ||
        /(^|\.)(localhost|local|internal|test|invalid|example)$/.test(host)) return '';
    return url.href;
  } catch {
    return '';
  }
}

function operationStatus(operation: Operation | undefined, target: Target): Status {
  if (operation?.id !== target.requestId || operation.kind !== 'photo') return 'unknown';
  switch (operation.status) {
    case 'processing':
    case 'preparing': return 'preparing';
    case 'sending':
    case 'publishing': return 'publishing';
    case 'ready':
    case 'completed':
    case 'failed': return operation.status;
    default: return 'unknown';
  }
}

function destinationName(network: Network, account: Account, choices: Account[]) {
  const name = network === 'instagram' ? '@' + account.display_name : account.display_name;
  const duplicate = choices.some(other => other.id !== account.id && other.display_name === account.display_name);
  return duplicate ? name + ' · ' + account.id : name;
}

export function SocialPhoto(props: Props) {
  return <Composer key={props.workspace} {...props}/>;
}

function Composer({workspace, api, facebook, instagram}: Props) {
  const {t, number} = useI18n();
  const [selection, setSelection] = useState({facebook: '', instagram: ''});
  const [url, setUrl] = useState('');
  const [preview, setPreview] = useState('');
  const [dimensions, setDimensions] = useState<{width: number; height: number}>();
  const [previewError, setPreviewError] = useState(false);
  const [caption, setCaption] = useState('');
  const [stage, setStage] = useState<Stage>('edit');
  const [targets, setTargets] = useState<Target[]>([]);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const choices = {facebook, instagram};
  const networks = ['facebook', 'instagram'] as const;
  const source = photoUrl(url);
  const ratio = dimensions ? dimensions.width / dimensions.height : 0;
  const incompatible = !!selection.instagram && !!dimensions && (ratio < 0.8 || ratio > 1.91);
  const missingAccount = networks.some(network => selection[network] &&
    !choices[network].some(account => account.id === selection[network]));
  const accountChanged = missingAccount || targets.some(target =>
    !choices[target.network].some(account => account.id === target.account.id && account.display_name === target.account.display_name));
  const canPrepare = (selection.facebook || selection.instagram) && !accountChanged &&
    dimensions && !incompatible && preview === source && !!source && !busy;
  const canReview = !busy && !accountChanged && targets.some(target => target.status === 'ready') &&
    targets.every(target => target.status === 'ready' || target.status === 'failed');
  const statusText = {
    preparing: t('Preparing photo'),
    ready: t('Ready to publish'),
    publishing: t('Awaiting confirmation'),
    completed: t('Published'),
    failed: t('Failed'),
    unknown: t('Result unconfirmed'),
  };
  if (!facebook.length && !instagram.length && stage === 'edit') return null;

  function changeUrl(value: string) {
    setUrl(value);
    setPreview('');
    setDimensions(undefined);
    setPreviewError(false);
  }

  function edit(clear: boolean) {
    if (inFlight.current) return;
    setTargets([]);
    if (accountChanged) setSelection({facebook: '', instagram: ''});
    setStage('edit');
    if (clear) {
      changeUrl('');
      setCaption('');
      setSelection({facebook: '', instagram: ''});
    }
  }

  async function operation(target: Target, action: 'prepare' | 'publish' | 'check'): Promise<Status> {
    const {network, account, requestId} = target;
    const base = `/${network}/${workspace}/connections/${account.id}`;
    let result: Operation | undefined;
    try {
      if (network === 'facebook') {
        if (action === 'check') {
          const {rows}: {rows: Operation[]} = await api(base + '/operations');
          result = rows.find(row => row.id === requestId);
        } else if (action === 'publish') {
          result = await api(base + '/photos', 'POST', {requestId, photoUrl: preview, caption: caption.trim(), confirm: true});
        }
      } else if (action === 'prepare') {
        result = await api(base + '/photos', 'POST', {requestId, imageUrl: preview, caption: caption.trim(), altText: ''});
      } else {
        const path = `${base}/operations/${requestId}/${action}`;
        result = await api(path, 'POST', action === 'publish' ? {confirm: true} : {});
      }
      return operationStatus(result, target);
    } catch {
      // A lost response could follow a successful publish. Only inspect the same operation.
      return 'unknown';
    }
  }

  async function run(items: Target[], action: 'prepare' | 'publish' | 'check') {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      await Promise.all(items.map(async target => {
        const status = await operation(target, action);
        setTargets(current => current.map(item => item.requestId === target.requestId ? {...item, status} : item));
      }));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  function prepare() {
    if (!canPrepare || inFlight.current || stage !== 'edit') return;
    const items: Target[] = [];
    for (const network of networks) {
      const account = choices[network].find(item => item.id === selection[network]);
      if (account) items.push({network, account, requestId: crypto.randomUUID(), status: network === 'instagram' ? 'preparing' : 'ready'});
    }
    setTargets(items);
    const instagramPost = items.find(item => item.network === 'instagram');
    setStage(instagramPost ? 'prepared' : 'review');
    if (instagramPost) void run([instagramPost], 'prepare');
  }

  function publish() {
    if (stage !== 'review' || !canReview || inFlight.current) return;
    const ready = targets.filter(target => target.status === 'ready');
    setStage('sent');
    setTargets(targets.map(item => item.status === 'ready' ? {...item, status: 'publishing'} : item));
    void run(ready, 'publish');
  }

  return <section className={styles.card} aria-label={t('Create a photo post')}>
    <header className={styles.heading}>
      <span className={styles.icon}><Icon name="channels" size={21}/></span>
      <div>
        <h2>{t('Create a photo post')}</h2>
        <p>{t('Choose a Facebook Page, an Instagram account, or both.')}</p>
      </div>
    </header>
    <div className={styles.grid}>
      <div className={styles.media}>
        <div className={styles.preview} aria-busy={!!preview && !dimensions && !previewError}>
          {preview && !previewError ? <>
            {/* Only fetch a public URL after the owner asks to load it. */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img key={preview} src={preview} referrerPolicy="no-referrer" alt={t('Post image preview')}
              onLoad={event => {
                const image = event.currentTarget;
                setDimensions({width: image.naturalWidth, height: image.naturalHeight});
              }}
              onError={() => { setPreviewError(true); setDimensions(undefined); }}/>
            {dimensions && <span className={styles.size}>{dimensions.width} × {dimensions.height}</span>}
          </> : <div className={styles.empty}>
            <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
              <rect x="3" y="3" width="18" height="18" rx="4"/><circle cx="8.5" cy="8.5" r="1.5"/>
              <path d="m4 17 5-5 4 4 3-3 5 5"/>
            </svg>
            <span>{previewError ? t('The photo could not load. Check that its URL is public.') : t('Photo preview')}</span>
          </div>}
        </div>
        {stage === 'edit' && <>
          <label className={styles.field}>{t('Photo URL')}
            <input type="url" autoComplete="off" maxLength={2048} placeholder="https://…" value={url} onChange={event => changeUrl(event.target.value)}/>
          </label>
          <div className={styles.previewControls}>
            <small>{t('Use a public HTTPS link to a JPEG photo.')}</small>
            <button type="button" className="button secondary" disabled={!source || (!!preview && !previewError)}
              onClick={() => { setPreviewError(false); setPreview(source); }}>{t('Load preview')}</button>
          </div>
          {incompatible && <p role="alert" className={styles.warning}>{t('Choose a photo with an aspect ratio between 4:5 and 1.91:1.')}</p>}
        </>}
      </div>
      <div className={styles.details}>
        {stage === 'edit' ? <>
          <div className={styles.destinations}>
            {networks.map(network => <label key={network} className={styles.field}>
              {network === 'facebook' ? t('Facebook destination') : t('Instagram destination')}
              <select disabled={!choices[network].length && !selection[network]} value={selection[network]}
                onChange={event => setSelection({...selection, [network]: event.target.value})}>
                {selection[network] && !choices[network].some(item => item.id === selection[network]) &&
                  <option value={selection[network]} disabled>{t('Account unavailable')}</option>}
                <option value="">{choices[network].length ? t('Skip this channel') : t('No connected account')}</option>
                {choices[network].map(item => <option key={item.id} value={item.id}>
                  {destinationName(network, item, choices[network])}
                </option>)}
              </select>
            </label>)}
          </div>
          <label className={styles.field}>{t('Post caption')}
            <textarea rows={6} maxLength={2200} placeholder={t('Write a caption...')} value={caption} onChange={event => setCaption(event.target.value)}/>
          </label>
          <div className={styles.count}>{number(caption.length)} / {number(2200)}</div>
          <div className={styles.actions}>
            {selection.instagram && <small>{t('Preparing shares the photo link and caption with Instagram. You’ll confirm before publishing.')}</small>}
            <button type="button" className="button primary" disabled={!canPrepare} onClick={prepare}>
              {selection.instagram ? t('Prepare post') : t('Review post')}<Icon name="arrow" size={16}/>
            </button>
          </div>
        </> : <>
          <h3>{stage === 'sent' ? t('Publication results') : stage === 'review' ? t('Review your post') : t('Post preparation')}</h3>
          <div className={styles.results} aria-live="polite">
            {targets.map(target => <div className={styles.outcome} key={target.requestId}>
              <div className={styles.row}>
                <div>
                  <small>{target.network === 'facebook' ? 'Facebook' : 'Instagram'}</small>
                  <strong>{destinationName(target.network, target.account, choices[target.network])}</strong>
                </div>
                <span className={styles.badge} data-status={target.status}>
                  {target.status === 'completed' && <Icon name="check" size={14}/>}{statusText[target.status]}
                </span>
              </div>
              {target.status === 'unknown' && <small>{t('Verify the result on this account before creating another post.')}</small>}
              {['preparing', 'publishing', 'unknown'].includes(target.status) &&
                <button type="button" className="text-button" disabled={busy} onClick={() => void run([target], 'check')}>
                  {target.network === 'facebook' ? t('Check Facebook status') : t('Check Instagram status')}
                </button>}
            </div>)}
          </div>
          <div className={styles.caption}>
            <small>{t('Post caption')}</small>
            <p>{caption.trim() || t('No caption')}</p>
          </div>
          {stage === 'review' && <p className={styles.confirm}>{t('Publish this photo and caption now to the accounts marked ready?')}</p>}
          <div className={styles.actions}>
            {stage === 'sent'
              ? <button type="button" className="button secondary" disabled={busy} onClick={() => edit(true)}>{t('New post')}</button>
              : <button type="button" className="text-button" disabled={busy} onClick={() => edit(false)}>{t('Edit draft')}</button>}
            {stage === 'prepared' && <button type="button" className="button primary" disabled={!canReview}
              onClick={() => setStage('review')}>{t('Review post')}<Icon name="arrow" size={16}/></button>}
            {stage === 'review' && <button type="button" className="button primary" disabled={!canReview}
              onClick={publish}>{t('Confirm publication')}</button>}
          </div>
        </>}
        {accountChanged && <p role="alert" className={styles.warning}>{t('Your account selection changed. Choose your destinations again.')}</p>}
      </div>
    </div>
  </section>;
}
