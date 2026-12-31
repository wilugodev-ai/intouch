'use client';

import {useEffect, useRef, useState} from 'react';
import {api} from '../lib/client';
import {useI18n} from './language';
import type {Connection} from '../lib/data';
import shared from './instagram-workspace.module.css';
import styles from './facebook-content.module.css';

type Post = {id: string; message: string; createdTime: string; permalink: string | null; reference: string};
type Comment = {id: string; message: string; createdTime: string; author: string | null; reference: string};
type Result<T> = {rows: T[]; after: string | null};
export type FacebookConnection = Connection & {
  contentConnected?: boolean;
  canPublishPosts?: boolean;
  canReplyToComments?: boolean;
};
type Props = {workspace: string; role: string; pages: FacebookConnection[]};
type Op = {id: string; kind: 'photo' | 'reply'; status: string; updated_at: string};

export function FacebookContent({workspace, pages, role}: Props) {
  const {t} = useI18n();
  const [selected, select] = useState('');
  const page = pages.find(item => item.id === selected) ?? pages[0];
  if (!page) return null;
  const canWrite = role === 'owner' || role === 'member';
  const canReply = canWrite && page.canReplyToComments === true;
  return <section aria-label={t('Facebook posts and comments')} className={shared.card}>
    <div className={styles.header}>
      <div><h2>{t('Facebook posts and comments')}</h2>
        <p>{t(canReply ? 'Review published posts and respond publicly as your Page.' :
          canWrite ? 'Comments are read-only here. Open the post on Facebook to reply.' :
          'Read published posts and public comments.')}</p></div>
      <label>{t('Facebook Page')}
        <select value={page.id} onChange={event => select(event.target.value)}>
          {pages.map(item => <option key={item.id} value={item.id}>{item.display_name}
            {pages.filter(p => p.display_name === item.display_name).length > 1 ? ' · ' + item.id : ''}</option>)}
        </select>
      </label>
    </div>
    <PageFeed key={page.id} name={page.display_name} canReply={canReply}
      base={'/facebook/' + workspace + '/connections/' + page.id}/>
  </section>;
}

function PageFeed({name, canReply, base}: {name: string; canReply: boolean; base: string}) {
  const {t, dateTime} = useI18n();
  const [posts, setPosts] = useState<Result<Post> | null>(null);
  const [post, setPost] = useState<Post | null>(null);
  const [comments, setComments] = useState<Result<Comment> | null>(null);
  const [comment, setComment] = useState<Comment | null>(null);
  const [message, setMessage] = useState('');
  const [activity, setActivity] = useState<Op[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [sent, setSent] = useState<string[]>([]);
  const running = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  async function run(action: () => Promise<void>) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setNotice('');
    setError('');
    try { await action(); }
    catch (err) { if (alive.current) setError((err as Error).message); }
    finally { running.current = false; if (alive.current) setBusy(false); }
  }

  function resetReply() { setComment(null); setMessage(''); }
  function loadPosts(after?: string) {
    void run(async () => {
      const result = await api(base + '/posts' + (after ? '?after=' + encodeURIComponent(after) : ''));
      setPosts(result);
      setPost(null);
      setComments(null);
      resetReply();
    });
  }

  function loadComments(item: Post, after?: string) {
    void run(async () => {
      const query = new URLSearchParams({reference: item.reference});
      if (after) query.set('after', after);
      const result = await api(base + '/posts/' + item.id + '/comments?' + query);
      setPost(item);
      setComments(result);
      resetReply();
    });
  }

  function reply() {
    if (!comment || !post || !message.trim() || !canReply || running.current || sent.includes(comment.id)) return;
    if (!confirm(t('Publish this reply publicly as {page}?', {page: name}) + '\n\n' + message.trim())) return;
    void run(async () => {
      const requestId = crypto.randomUUID();
      setSent(ids => [...ids, comment.id]);
      let result: Op;
      try {
        result = await api(base + '/posts/' + post.id + '/comments/' + comment.id + '/replies', 'POST',
          {requestId, reference: comment.reference, message: message.trim(), confirm: true});
      } catch {
        setError('Reply unconfirmed. Check Facebook and recent activity before trying again.');
        return;
      }
      if (result.id !== requestId || result.status !== 'completed') {
        if (result.id === requestId && result.status === 'failed') {
          setSent(ids => ids.filter(id => id !== comment.id));
          setError('Facebook rejected the reply. Check your Page access.');
        } else setError('Reply unconfirmed. Check Facebook and recent activity before trying again.');
        return;
      }
      setNotice('Reply published on Facebook.');
      resetReply();
    });
  }

  return <div aria-busy={busy}>
    <div className={styles.actions}>
      <button className="button secondary" disabled={busy} onClick={() => loadPosts()}>
        {t(posts ? 'Reload Facebook posts' : 'Load Facebook posts')}</button>
      <button className="text-button" disabled={busy} onClick={() => void run(async () => {
        const result = await api(base + '/operations');
        setActivity(result.rows);
      })}>{t('Recent Facebook activity')}</button>
    </div>
    {busy && <p role="status">{t('Working...')}</p>}
    {error && <p role="alert" className={shared.notice} data-tone="error">{t(error)}</p>}
    {notice && <p role="status" className={shared.notice} data-tone="success">{t(notice)}</p>}
    {activity && <div className={styles.history}>
      {!activity.length && <p>{t('No recent activity.')}</p>}
      {activity.map(item => <div key={item.id}><span>{t(item.kind === 'reply' ? 'Public reply' : 'Photo post')}</span>
        <time>{dateTime(item.updated_at)}</time><strong>{t(item.status)}</strong></div>)}
      <button className="text-button" onClick={() => setActivity(null)}>{t('Close')}</button>
    </div>}
    {posts && <div className={styles.feed}>
      <div className={styles.posts}>
        {!posts.rows.length && <p>{t('No published Facebook posts found.')}</p>}
        {posts.rows.map(item => <button key={item.id} className={styles.post} disabled={busy}
          aria-pressed={post?.id === item.id} onClick={() => loadComments(item)}>
          <time>{dateTime(item.createdTime)}</time>
          <span>{item.message || t('Post without a caption')}</span>
          <strong>{t('View comments')}</strong>
        </button>)}
        {posts.after && <button className="text-button" disabled={busy}
          onClick={() => loadPosts(posts.after!)}>{t('Older posts')}</button>}
      </div>
      <div className={styles.comments}>
        {!post && <p>{t('Select a Facebook post to load its comments.')}</p>}
        {post && <>
          <h3>{name}</h3><p>{post.message || t('Post without a caption')}</p>
          {post.permalink && <a href={post.permalink} target="_blank" rel="noopener noreferrer">{t('View on Facebook')} ↗</a>}
          <div className={styles.actions}><strong>{t('Comments')}</strong>
            <button className="text-button" disabled={busy} onClick={() => loadComments(post)}>{t('Refresh comments')}</button>
          </div>
          {comments && !comments.rows.length && <p>{t('No comments on this post yet.')}</p>}
          {comments?.rows.map(item => <article className={styles.comment} key={item.id}>
            <strong>{item.author || t('Facebook user')}</strong><time>{dateTime(item.createdTime)}</time>
            <p>{item.message || t('Non-text comment')}</p>
            {canReply && !sent.includes(item.id) && comment?.id !== item.id &&
              <button className="text-button" disabled={busy} onClick={() => {setComment(item); setMessage('');}}>{t('Reply publicly')}</button>}
            {sent.includes(item.id) && <small>{t('Reply requested. Check recent activity for status.')}</small>}
            {canReply && comment?.id === item.id && <form onSubmit={e => {e.preventDefault(); reply();}}>
              <label>{t('Public reply as {page}', {page: name})}
                <textarea rows={3} value={message} maxLength={2000} required disabled={busy || sent.includes(item.id)}
                  onChange={event => setMessage(event.target.value)}/>
              </label>
              <div className={styles.actions}>
                <button className="button primary" disabled={busy || !message.trim() || sent.includes(item.id)}>{t('Publish reply')}</button>
                <button type="button" className="text-button" disabled={busy} onClick={resetReply}>{t('Cancel')}</button>
              </div>
            </form>}
          </article>)}
          {comments?.after && <button className="text-button" disabled={busy}
            onClick={() => loadComments(post, comments.after!)}>{t('More comments')}</button>}
        </>}
      </div>
    </div>}
  </div>;
}
