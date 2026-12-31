'use client';

import {useCallback, useEffect, useRef, useState, type FormEvent} from 'react';
import {api} from '../lib/client';
import {initials} from '../lib/data';
import {useI18n} from './language';
import Icon from './symbol';
import styles from './instagram-workspace.module.css';

type Connection = {id: string; display_name: string; status: string; messagingStatus?: string};
type Config = {enabled: boolean; schemaReady: boolean; connections: Connection[]; role?: string};
type Conversation = {
  id: string;
  connection_id: string;
  status: string;
  last_inbound_at: string | null;
  external_participant?: string | null;
  contact?: {name: string} | null;
  selfTest?: boolean;
};
type Message = {id: string; body: string; direction: string; created_at: string; delivery_status: string; kind?: string};
type Page<T> = {rows: T[]; total: number};
type Props = {
  channel: 'Instagram' | 'Facebook';
  workspace: string;
  canEdit: boolean;
  customer?: string;
  initialConversation?: string;
  onOpenChannels?: () => void;
};
type Notice = {text: string; tone?: 'info' | 'success' | 'error'};

function errorNotice(reason: unknown): Notice {
  return {text: (reason as Error).message, tone: 'error'};
}

function facebookPlaceholder(item: Conversation) {
  return !!item.external_participant && item.contact?.name === 'Facebook user ' + item.external_participant;
}

// Share cooldowns between the inbox and customer page. Keep only local thread keys and times.
const nameChecks = new Map<string, {inbound: string | null; expires: number}>();

function missingNames(base: string, config: Config, rows: Conversation[]) {
  const now = Date.now();
  for (const [key, check] of nameChecks) {
    if (check.expires <= now) nameChecks.delete(key);
  }
  const active = new Set(config.connections.filter(page => page.status === 'connected').map(page => page.id));
  const threads: string[] = [];
  for (const row of rows) {
    if (!active.has(row.connection_id) || !facebookPlaceholder(row)) continue;
    const key = base + '/' + row.id;
    const previous = nameChecks.get(key);
    if (previous && previous.inbound === row.last_inbound_at) continue;
    nameChecks.set(key, {inbound: row.last_inbound_at, expires: now + 3_600_000});
    threads.push(row.id);
    if (threads.length === 25) break;
  }
  return threads;
}

// Keep responses from an earlier thread, page or refresh out of the current view.
function usePoll(load: (current: () => boolean) => Promise<void>, revision: number) {
  useEffect(() => {
    let generation = 0;
    const poll = () => {
      const request = ++generation;
      void load(() => request === generation);
    };
    const initial = setTimeout(poll, 0);
    const interval = setInterval(() => {
      if (document.visibilityState === 'visible') poll();
    }, 15000);
    return () => {
      generation++;
      clearTimeout(initial);
      clearInterval(interval);
    };
  }, [load, revision]);
}

async function syncInstagram(base: string, connected: boolean, hasThreads: boolean): Promise<Notice> {
  if (!connected && !hasThreads) {
    return {text: 'Connect Instagram messaging in Channels to receive and reply to messages.'};
  }
  type Account = {username: string; conversations: number; received: number; hasMore: boolean; problem: string | null};
  const {accounts}: {accounts: Account[]} = await api(base + '/sync', 'POST', {});
  const problem = accounts.find(account => account.problem);
  if (problem) return {text: `@${problem.username}: ${problem.problem}`, tone: 'error'};
  if (!accounts.length) return {text: 'Connect an Instagram account in Channels to receive messages.'};
  const received = accounts.some(account => account.received > 0);
  if (accounts.some(account => account.hasMore)) {
    return {text: received
      ? 'Some available messages were synced, but the Instagram check is incomplete. More conversations may be available.'
      : 'The Instagram check is incomplete. We cannot confirm whether more conversations are available.'};
  }
  if (connected && accounts.every(account => account.conversations === 0)) {
    return {text: 'No conversations were returned by Instagram. Your account is connected; available messages will appear here when received.'};
  }
  if (!received) return {text: 'Instagram was checked. No incoming messages were available to sync.'};
  return {text: 'Available incoming Instagram messages are now synced.', tone: 'success'};
}

export function MessagingInbox({channel, workspace, canEdit, customer, initialConversation = '', onOpenChannels}: Props) {
  const {t, dateTime} = useI18n();
  const facebook = channel === 'Facebook';
  const label = facebook ? 'Messenger' : 'Instagram';
  const base = `/${channel.toLowerCase()}/${workspace}`;
  const [config, setConfig] = useState<Config>();
  const [threads, setThreads] = useState<Page<Conversation>>();
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState(initialConversation);
  const [messages, setMessages] = useState<Page<Message> & {canReply: boolean}>();
  const [messagePage, setMessagePage] = useState(0);
  const [messageLoading, setMessageLoading] = useState(false);
  const [revision, setRevision] = useState(0);
  const [notice, setNotice] = useState<Notice>();
  const [reply, setReply] = useState('');
  const [sending, setSending] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [checkedAt, setCheckedAt] = useState('');
  const draft = useRef<{requestId: string; body: string} | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const thread = threads?.rows.find(item => item.id === selected);
  const connections = config?.connections ?? [];
  const connected = connections.filter(item => (item.messagingStatus ?? item.status) === 'connected');
  const canReply = config?.enabled && messages?.canReply;
  const canConnect = !facebook || config?.role === 'owner';
  const latestId = messages?.rows.at(-1)?.id;

  const loadThreads = useCallback(async (current: () => boolean) => {
    try {
      const configuration: Config = await api(base + '/configuration');
      if (!current()) return;
      setConfig(configuration);
      if (!configuration.schemaReady) {
        setThreads({rows: [], total: 0});
        return;
      }
      const query = new URLSearchParams({page: String(page)});
      if (customer) query.set('contact', customer);
      const path = `${base}/conversations?${query}`;
      const value: Page<Conversation> = await api(path);
      if (!current()) return;
      setThreads(value);
      if (page > 0 && !value.rows.length) setPage(Math.max(0, Math.ceil(value.total / 25) - 1));
      if (!facebook || !canEdit || !configuration.enabled ||
          (configuration.role !== 'owner' && configuration.role !== 'member')) return;
      const pending = missingNames(base, configuration, value.rows);
      if (!pending.length) return;
      try {
        const {updated} = await api(base + '/contact-names', 'POST', {threads: pending});
        if (updated > 0 && current()) {
          const refreshed: Page<Conversation> = await api(path);
          if (current()) setThreads(refreshed);
        }
      } catch {
        // Name lookup is optional. Keep the current threads, draft and reply controls usable.
      }
    } catch (reason) {
      if (current()) {
        setConfig(undefined);
        setNotice(errorNotice(reason));
      }
    }
  }, [base, page, customer, facebook, canEdit]);

  const loadMessages = useCallback(async (current: () => boolean) => {
    if (!selected) return;
    setMessageLoading(true);
    try {
      const value = await api(`${base}/conversations/${selected}/messages?page=${messagePage}`);
      if (!current()) return;
      const rows = value.rows.map((message: Message) => {
        const stale = message.delivery_status === 'sending' && Date.now() - Date.parse(message.created_at) > 120000;
        return stale ? {...message, delivery_status: 'unknown'} : message;
      });
      setMessages({...value, rows});
    } catch (reason) {
      if (current()) {
        setMessages(undefined);
        setNotice(errorNotice(reason));
      }
    } finally {
      if (current()) setMessageLoading(false);
    }
  }, [base, selected, messagePage]);

  usePoll(loadThreads, revision);
  usePoll(loadMessages, revision);
  useEffect(() => {
    if (list.current && latestId && messagePage === 0) list.current.scrollTop = list.current.scrollHeight;
  }, [latestId, messagePage]);

  function choose(id: string) {
    if (id === selected || sending) return;
    setSelected(id);
    setMessages(undefined);
    setMessagePage(0);
    setReply('');
    draft.current = null;
    setNotice(undefined);
  }

  async function refresh() {
    if (syncing) return;
    setSyncing(true);
    setNotice(undefined);
    try {
      // Messenger receives Page webhooks. Only Instagram supports a provider history sync.
      if (!facebook && canEdit && config?.enabled) {
        setNotice(await syncInstagram(base, connected.length > 0, !!threads?.rows.length));
      }
      setCheckedAt(new Date().toISOString());
      setRevision(value => value + 1);
    } catch (reason) {
      setNotice(errorNotice(reason));
    } finally {
      setSyncing(false);
    }
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const body = reply.trim();
    if (!selected || sending || !body || !canEdit || !canReply) return;
    if (draft.current?.body !== body) draft.current = {requestId: crypto.randomUUID(), body};
    setSending(true);
    setNotice(undefined);
    try {
      const result: Message = await api(`${base}/conversations/${selected}/messages`, 'POST', draft.current);
      if (result.delivery_status === 'failed') {
        setNotice({tone: 'error', text: `${label} did not send this reply. Check the connection before sending a new message.`});
      } else if (['accepted', 'sent', 'delivered', 'read'].includes(result.delivery_status)) {
        setReply('');
        draft.current = null;
        setNotice({tone: 'success', text: `${label} accepted the reply.`});
      } else {
        setNotice({text: 'Delivery is not confirmed. Refresh this conversation before trying a new message.'});
      }
      setMessagePage(0);
      setRevision(value => value + 1);
    } catch (reason) {
      setNotice(errorNotice(reason));
    } finally {
      setSending(false);
    }
  }

  function pageName(item?: Conversation) {
    return facebook && item ? connections.find(account => account.id === item.connection_id)?.display_name : undefined;
  }

  function contactName(item?: Conversation) {
    return facebook && item && facebookPlaceholder(item) ? undefined : item?.contact?.name;
  }

  let emptyHeading = facebook ? 'Bring Messenger into your inbox' : 'Bring Instagram into your inbox';
  let emptyHelp = facebook
    ? 'Connect a Facebook Page to read and reply to customer messages.'
    : 'Connect a professional Instagram account to manage customer messages with your team.';
  if (threads?.rows.length) {
    emptyHeading = 'A conversation starts here';
    emptyHelp = 'Select a conversation to read its messages and reply.';
  } else if (connected.length) {
    emptyHeading = 'Ready for your first conversation';
    emptyHelp = facebook
      ? 'New messages sent to your Facebook Page will appear here.'
      : 'Once Instagram makes a conversation available, you can read and reply to it here.';
  } else if (facebook && !config?.enabled) {
    emptyHeading = 'Messenger is unavailable';
    emptyHelp = 'Check Messenger setup in Channels.';
  } else if (!canConnect) {
    emptyHelp = 'Ask your workspace owner to connect a Facebook Page.';
  }

  return <section className={styles.inbox} aria-label={t(`${label} inbox`)}>
    <div className={styles.toolbar}>
      <div>
        <h2>{t(`${label} conversations`)}</h2>
        <div className={styles.accountMeta}>
          {connected.map(item => <span key={item.id}>{facebook ? '' : '@'}{item.display_name}</span>)}
          {connected.length > 0 && <span className={styles.badge}>{t('Connected')}</span>}
          {checkedAt && <span>{t('Last checked')} {dateTime(checkedAt)}</span>}
        </div>
      </div>
      <button className="button secondary" disabled={sending || syncing} onClick={() => void refresh()}>
        {t(syncing && !facebook ? 'Checking Instagram...' : 'Refresh messages')}
      </button>
    </div>
    {notice && <div className={styles.notice} data-tone={notice.tone} role="status">
      <Icon name={notice.tone === 'success' ? 'check' : 'chat'} size={18}/><span>{t(notice.text)}</span>
    </div>}
    <div className={styles.layout} data-selected={!!selected} data-empty={!!threads && !threads.rows.length && !selected}>
      <aside className={styles.threadList} aria-label={t('Conversations')}>
        <div className={styles.listHeading}>
          <span>{t('Conversations')}</span><span className={styles.count}>{threads?.total ?? 0}</span>
        </div>
        {!threads && !notice && <div className={styles.listEmpty} role="status">{t('Loading conversations...')}</div>}
        {threads?.rows.map(item =>
          <button className={styles.thread} aria-pressed={selected === item.id} key={item.id}
            disabled={sending} onClick={() => choose(item.id)}>
            <span className={styles.avatar}>{initials(contactName(item) || label)}</span>
            <span>
              <strong>{item.selfTest ? t('Instagram self-test') : contactName(item) || t(`${label} contact`)}</strong>
              {pageName(item) && <small>{pageName(item)}</small>}
              <small>{t(item.status)}{item.last_inbound_at ? ' · ' + dateTime(item.last_inbound_at) : ''}</small>
            </span>
          </button>)}
        {threads && !threads.rows.length && <div className={styles.listEmpty}>
          <Icon name="inbox" size={28}/><strong>{t('No conversations yet')}</strong>
          <span>{t(`New ${label} conversations will appear here.`)}</span>
        </div>}
        {threads && threads.total > 25 && <nav className={styles.pagination} aria-label={t(`${label} conversation pages`)}>
          <button className="text-button" disabled={!page} onClick={() => setPage(page - 1)}>{t('Previous')}</button>
          <span>{page + 1}</span>
          <button className="text-button" disabled={(page + 1) * 25 >= threads.total} onClick={() => setPage(page + 1)}>{t('Next')}</button>
        </nav>}
      </aside>
      <div className={styles.chat}>
        {selected ? <>
          <div className={styles.chatHeading}>
            <button className={styles.back} aria-label={t('Back to conversations')} disabled={sending} onClick={() => choose('')}>
              <Icon name="arrow" size={20}/>
            </button>
            <span className={styles.avatar}>{initials(contactName(thread) || label)}</span>
            <div>
              <strong>{thread?.selfTest ? t('Instagram self-test') : contactName(thread) || t(`${label} conversation`)}</strong>
              <small>{pageName(thread) ?? label}{messages && ' · ' + t(canReply ? 'Replies available' : 'Reply window closed')}</small>
            </div>
          </div>
          {thread?.selfTest && <p className={styles.notice}>{t('This is a self-test with your own Instagram account, not a customer conversation.')}</p>}
          <div ref={list} className={styles.messages} aria-label={t('Conversation messages')} aria-busy={messageLoading}>
            {messages && messages.total > 50 && <nav className={styles.pagination} aria-label={t('Message pages')}>
              <button className="text-button" disabled={messageLoading || (messagePage + 1) * 50 >= messages.total}
                onClick={() => setMessagePage(messagePage + 1)}>{t('Older messages')}</button>
              <span>{t('Page')} {messagePage + 1}</span>
              <button className="text-button" disabled={messageLoading || messagePage === 0}
                onClick={() => setMessagePage(messagePage - 1)}>{t('Newer messages')}</button>
            </nav>}
            {messages?.rows.map(message =>
              <article className={styles.bubble} data-direction={message.direction} key={message.id}>
                <p>{facebook && message.kind === 'unsupported' ? t('[Open Messenger to view this message]') : message.body}</p>
                <small>{dateTime(message.created_at)}{message.direction === 'outbound' && ' · ' + t(message.delivery_status)}</small>
              </article>)}
            {messages && !messages.rows.length && !messageLoading && <p className={styles.listEmpty}>{t('No messages in this conversation yet.')}</p>}
          </div>
          {canEdit ? <form className={styles.composer} onSubmit={send}>
            <label>{t('Reply')}
              <textarea aria-label={t(`${label} reply`)} placeholder={t('Write a reply...')} maxLength={facebook ? 2000 : 1000}
                rows={2} disabled={sending || !canReply} value={reply} onChange={event => setReply(event.target.value)}/>
            </label>
            <div className={styles.composerFooter}>
              <small>{t(canReply ? 'Text replies are available during the 24 hours after the customer’s latest message.'
                : 'Ask the customer to message your business again to reopen the text-reply window.')}</small>
              <button className="button primary" disabled={sending || !canReply || !reply.trim()}>
                <Icon name="arrow" size={16}/>{t(sending ? 'Sending...' : 'Send reply')}
              </button>
            </div>
          </form> : <p className={styles.readOnly}>{t('Your viewer role allows reading conversations.')}</p>}
        </> : threads && <div className={styles.emptyChat}>
          <span className={styles.emptyIcon}><Icon name="chat" size={30}/></span>
          <h3>{t(emptyHeading)}</h3>
          <p>{t(emptyHelp)}</p>
          {onOpenChannels && canConnect && !connected.length &&
            <button className="button primary" onClick={onOpenChannels}>
              {t(facebook ? 'Connect Facebook Page' : 'Connect Instagram')}<Icon name="arrow" size={16}/>
            </button>}
          {onOpenChannels && canConnect && connected.length > 0 && !threads.rows.length &&
            <button className="button secondary" onClick={onOpenChannels}>{t('Manage connection')}</button>}
        </div>}
      </div>
    </div>
  </section>;
}
