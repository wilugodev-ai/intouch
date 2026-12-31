'use client';

import {useCallback, useEffect, useRef, useState} from 'react';
import {api} from '../lib/client';
import {initials, type Connection} from '../lib/data';
import {authorizeMeta, closePopup} from '../lib/meta-authorization';
import {useI18n} from './language';
import Icon from './symbol';
import styles from './instagram-workspace.module.css';
import {InstagramConnections, type InstagramConfig} from './instagram';
import {FacebookContent, type FacebookConnection} from './facebook-content';
import {SocialPhoto} from './social-photo';

type Config = {enabled: boolean; contentEnabled?: boolean; role: string; connections: FacebookConnection[]};
type FacebookPage = {id: string; name: string};
type Selection = {selectionId: string; pages: FacebookPage[]; expiresIn: number};
type Action = 'authorize' | 'select' | 'disconnect' | 'content' | 'disable';
type Props = {workspace: string; refresh: () => Promise<void>};

function contentDescription(page: FacebookConnection) {
  if (!page.contentConnected) return 'Authorize this Page separately to read posts and public comments.';
  if (page.canPublishPosts === true) {
    return page.canReplyToComments === true
      ? 'Owners can publish photos. Owners and members can reply to public comments.'
      : 'Owners can publish photos. Comments are read-only here.';
  }
  return page.canReplyToComments === true
    ? 'Owners and members can reply to public comments.'
    : 'Your team has read-only access to posts and public comments.';
}

export function SocialChannels(props: Props) {
  const [instagram, setInstagram] = useState<InstagramConfig | null>(null);
  return <>
    <InstagramConnections {...props} onConfig={setInstagram}/>
    <FacebookConnections {...props} instagram={instagram}/>
  </>;
}

export function FacebookConnections({workspace, refresh, instagram}: Props & {instagram?: InstagramConfig | null}) {
  const {t} = useI18n();
  const [config, setConfig] = useState<Config | null>(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<Action | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [pageId, setPageId] = useState('');
  const active = useRef<AbortController | null>(null);
  const alive = useRef(false);
  const base = `/facebook/${workspace}`;

  const load = useCallback(async () => {
    try {
      const value: Config = await api(base + '/configuration');
      if (alive.current) setConfig(value);
    } catch (reason) {
      if (alive.current) setError((reason as Error).message || 'Facebook could not load your Pages. Please try again.');
    }
  }, [base]);

  useEffect(() => {
    alive.current = true;
    const timer = setTimeout(() => void load(), 0);
    return () => {
      alive.current = false;
      clearTimeout(timer);
      active.current?.abort();
    };
  }, [load]);

  function clearChoice() {
    setSelection(null);
    setPageId('');
  }

  useEffect(() => {
    if (!selection) return;
    const expiry = setTimeout(() => {
      clearChoice();
      if (!active.current) setError('The Page selection expired. Connect Facebook again.');
    }, selection.expiresIn * 1000);
    return () => clearTimeout(expiry);
  }, [selection]);

  async function authorize(signal: AbortSignal) {
    const popup = window.open('about:blank', '_blank', 'width=620,height=760');
    if (!popup) throw new Error('Allow pop-ups for Touchlumo to connect a Facebook Page.');
    const close = () => closePopup(popup);
    signal.addEventListener('abort', close);
    try {
      const signup = await api(base + '/signup', 'POST');
      if (signal.aborted) return;
      const code = await authorizeMeta(popup, 'facebook', signup, signal);
      if (signal.aborted) return;
      setWaiting(false);
      const result = await api(base + '/connect', 'POST', {state: signup.state, code});
      if (signal.aborted) return;
      const {pages, selectionId, expiresIn} = result;
      if (!Array.isArray(pages) || typeof selectionId !== 'string' || !selectionId ||
        pages.some(page => typeof page?.id !== 'string' || !/^\d+$/.test(page.id) || typeof page.name !== 'string' || !page.name)) {
        throw new Error('Facebook could not load your Pages. Please try again.');
      }
      if (!pages.length) throw new Error('No Pages were shared. Choose a Facebook Page you can message from.');
      if (!Number.isFinite(expiresIn) || expiresIn <= 0) throw new Error('The Page selection expired. Connect Facebook again.');
      setSelection({selectionId, pages, expiresIn: Math.min(600, expiresIn)});
    } catch (reason) {
      close();
      throw reason;
    } finally {
      signal.removeEventListener('abort', close);
    }
  }

  async function run(action: Action, connection?: Connection) {
    if (active.current || config?.role !== 'owner') return;
    if (connection && action === 'disconnect' && !confirm(t('Disconnect {page}? Saved Messenger conversations will stay in this workspace.', {page: connection.display_name}))) return;
    if (connection && action === 'disable' && !confirm(t('Disable posts and comments for {page}? Messenger will stay connected.', {page: connection.display_name}))) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(action);
    setWaiting(action === 'authorize' || action === 'content');
    setNotice('');
    setError('');
    try {
      if (action === 'authorize') {
        await authorize(controller.signal);
        return;
      }
      if (action === 'content' && connection) {
        const url = base + '/connections/' + connection.id + '/content';
        const popup = window.open('about:blank', '_blank', 'width=620,height=760');
        if (!popup) throw new Error('Allow pop-ups for Touchlumo to connect a Facebook Page.');
        const close = () => closePopup(popup);
        controller.signal.addEventListener('abort', close);
        try {
          const signup = await api(url + '/signup', 'POST');
          if (controller.signal.aborted) return;
          const code = await authorizeMeta(popup, 'facebook', signup, controller.signal);
          if (controller.signal.aborted) return;
          setWaiting(false);
          await api(url + '/connect', 'POST', {state: signup.state, code});
        } finally {
          controller.signal.removeEventListener('abort', close);
          close();
        }
      } else if (action === 'disable' && connection) {
        await api(base + '/connections/' + connection.id + '/content', 'DELETE');
      } else if (action === 'disconnect' && connection) {
        await api(`${base}/connections/${connection.id}`, 'DELETE');
      } else if (action === 'select' && selection?.pages.some(page => page.id === pageId)) {
        await api(base + '/select', 'POST', {selectionId: selection.selectionId, pageId});
      } else {
        return;
      }
      if (controller.signal.aborted) return;
      clearChoice();
      setNotice(action === 'content' ? 'Facebook posts and comments enabled.' :
        action === 'disable' ? 'Facebook posts and comments disabled.' :
        action === 'select' ? 'Facebook Page connected.' : 'Facebook Page disconnected.');
      await Promise.all([load(), refresh()]);
    } catch (reason) {
      if (alive.current && !controller.signal.aborted) setError((reason as Error).message);
    } finally {
      if (active.current === controller) {
        active.current = null;
        setWaiting(false);
        setBusy(null);
      }
    }
  }

  const owner = config?.role === 'owner';
  const connected = config?.connections.some(page => page.status === 'connected');
  const reconnect = config?.connections.some(page => page.status === 'reauthorize');
  const connectLabel = reconnect ? 'Reconnect Facebook Page' : connected ? 'Add Facebook Page' : 'Connect Facebook Page';

  const pages = config?.contentEnabled ? config.connections.filter(page => page.contentConnected && page.status === 'connected') : [];
  const publishingPages = owner ? pages.filter(page => page.canPublishPosts === true) : [];
  const accounts = instagram?.contentEnabled && instagram.role === 'owner'
    ? instagram.connections.filter(account => account.contentConnected && account.status === 'connected') : [];
  return <><section className={styles.card} aria-label={t('Facebook Page connections')}>
    <div className={styles.cardHeader}>
      <span className={styles.brand}><Icon name="chat" size={24}/></span>
      <div><h2>Facebook Messenger</h2><p>{t('Keep every conversation from your Facebook Page in one place.')}</p></div>
    </div>
    {notice && <p role="status" className={styles.notice} data-tone="success">{t(notice)}</p>}
    {error && <p role="alert" className={styles.notice} data-tone="error">{t(error)}</p>}
    {!config && !error && <p role="status">{t('Loading Facebook Pages...')}</p>}
    {config?.connections.map(page => <div className={styles.account} key={page.id}>
      <span className={styles.avatar}>{initials(page.display_name)}</span>
      <div className={styles.accountDetails}>
        <strong>{page.display_name}</strong>
        <div className={styles.accountCapabilities}>
          <span className={styles.badge + (page.status === 'connected' ? '' : ' ' + styles.pending)}>
            {t(page.status === 'reauthorize' ? 'Reconnect required' : page.status)}
          </span>
        </div>
      </div>
      {owner && page.status !== 'disconnected' && <button className={styles.disconnect}
        disabled={!!busy || !!selection} onClick={() => void run('disconnect', page)}>{t('Disconnect')}</button>}
    </div>)}
    {waiting && <div className={styles.connectFooter}>
      <p>{t(busy === 'content' ? 'Share the same Facebook Page selected in Touchlumo.' : 'Complete Facebook sign-in, then return here to choose a Page.')}</p>
      <button className="button secondary" onClick={() => {
        active.current?.abort();
        active.current = null;
        setWaiting(false);
        setBusy(null);
        setNotice('Facebook connection was cancelled.');
      }}>{t('Cancel connection')}</button>
    </div>}
    {owner && selection && <form className={styles.accountSelection} onSubmit={event => {
      event.preventDefault();
      void run('select');
    }}>
      <h3>{t('Choose your Facebook Page')}</h3>
      <label htmlFor="facebook-page">{t('Page for this workspace')}</label>
      <select id="facebook-page" value={pageId} disabled={!!busy} onChange={event => setPageId(event.target.value)}>
        <option value="">{t('Choose a Page')}</option>
        {selection.pages.map(page => <option key={page.id} value={page.id}>{page.name} · {page.id}</option>)}
      </select>
      <div className={styles.selectionActions}>
        <button className="button primary" disabled={!!busy || !pageId}>{t(busy === 'select' ? 'Connecting Page...' : 'Connect selected Page')}</button>
        <button className="button secondary" type="button" disabled={!!busy} onClick={() => { clearChoice(); setError(''); }}>{t('Cancel')}</button>
      </div>
    </form>}
    {owner && config.enabled && !selection && !waiting && <div className={styles.connectFooter}>
      <button className={'button ' + (connected && !reconnect ? 'secondary' : 'primary')}
        disabled={!!busy} onClick={() => void run('authorize')}>
        <Icon name={connected ? 'plus' : 'channels'} size={16}/>{t(busy === 'authorize' ? 'Loading Facebook Pages...' : connectLabel)}
      </button>
      <p>{t('Sign in with a Facebook account that can manage messages for your Page.')}</p>
    </div>}
    {owner && !config.enabled && <p className={styles.notice}>{t('Ask Touchlumo support to enable Messenger, then check again to connect your Page.')}</p>}
    {config && !owner && !connected && <p className={styles.readOnly}>{t('Ask your workspace owner to connect a Facebook Page.')}</p>}
    {((owner && !config.enabled) || (!config && error)) && <button className="button secondary" onClick={() => {
      setError('');
      void load();
    }}>{t('Try again')}</button>}
    {owner && config?.contentEnabled && config.connections.filter(page => page.status === 'connected').map(page =>
      <div className={styles.contentAccess} key={page.id}>
        <div><h3>{t('Posts and comments')} · {page.display_name}</h3>
          <p>{t(contentDescription(page))}</p></div>
        <button className="button secondary" disabled={!!busy || !!selection}
          onClick={() => void run(page.contentConnected ? 'disable' : 'content', page)}>
          {t(page.contentConnected ? 'Disable posts and comments' : 'Enable posts and comments')}
        </button>
      </div>)}
  </section>
  {config && pages.length > 0 && <FacebookContent workspace={workspace} pages={pages} role={config.role}/>}
  {publishingPages.length > 0 && <SocialPhoto
    workspace={workspace} api={api} facebook={publishingPages} instagram={accounts}/>}
  </>;
}
