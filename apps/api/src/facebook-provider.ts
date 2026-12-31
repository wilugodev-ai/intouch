import { BadRequestException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { createHmac } from 'node:crypto';
import { facebookId, facebookMessageId } from './facebook-rules';
import { publicPhotoUrl } from './instagram-content-rules';

export type FacebookPage = { id: string; name: string };
type PageChoice = FacebookPage & { token?: string };
type GraphResult = Record<string, unknown>;
type GraphOptions = {
  content?: boolean;
  token?: string;
  query?: Record<string, string>;
  body?: GraphResult;
  deadline?: number;
};

const userPermissions = ['pages_show_list', 'pages_manage_metadata', 'pages_messaging'];
const pagePermissions = ['pages_manage_metadata', 'pages_messaging'];
const contentPagePermissions = ['pages_read_engagement', 'pages_read_user_content'];
const contentUserPermissions = ['pages_show_list', ...contentPagePermissions];

export class FacebookFailure extends Error {
  constructor(public readonly code: number, public readonly uncertain = false) {
    super('Facebook could not complete this request.');
  }
}

function validToken(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 20 && value.length <= 20_000 && /^[!-~]+$/.test(value);
}

function expiry(metadata: GraphResult): string | null {
  let firstExpiry = Infinity;
  for (const seconds of [metadata.expires_at, metadata.data_access_expires_at ?? 0]) {
    if (seconds === 0) continue; // Meta can issue a Page token without a scheduled expiration.
    if (typeof seconds !== 'number' || !Number.isSafeInteger(seconds) || seconds * 1000 <= Date.now() + 60_000
        || seconds * 1000 > 8.64e15) {
      throw new BadRequestException('Facebook access has expired. Connect again.');
    }
    firstExpiry = Math.min(firstExpiry, seconds);
  }
  return Number.isFinite(firstExpiry) ? new Date(firstExpiry * 1000).toISOString() : null;
}

function canManageMessages(tasks: unknown): boolean {
  if (!Array.isArray(tasks)) return false;
  if (tasks.includes('PROFILE_PLUS_FULL_CONTROL')) return true;
  const messaging = tasks.includes('MESSAGING') || tasks.includes('PROFILE_PLUS_MESSAGING') || tasks.includes('PAGES_MESSAGING');
  return messaging && (tasks.includes('MODERATE') || tasks.includes('PROFILE_PLUS_MODERATE'));
}

function canReadComments(tasks: unknown): boolean {
  // The feed uses comment IDs, which require the Page's moderation task.
  return Array.isArray(tasks) && (tasks.includes('PROFILE_PLUS_FULL_CONTROL')
    || tasks.includes('MODERATE') || tasks.includes('PROFILE_PLUS_MODERATE'));
}

// Some tokens grant different permissions for different subsets of Pages.
function grantedForPage(metadata: GraphResult, pageId: string, content: boolean): boolean {
  if (metadata.granular_scopes === undefined) return true;
  if (!Array.isArray(metadata.granular_scopes)) return false;
  const permissions = content ? contentUserPermissions : userPermissions;
  return metadata.granular_scopes.every(grant => {
    if (!permissions.includes(grant?.scope) || grant.target_ids == null) return true;
    return Array.isArray(grant.target_ids) && grant.target_ids.includes(pageId);
  });
}

function childOf(id: unknown, parent: string): id is string {
  return typeof id === 'string' && id.startsWith(parent + '_') && facebookId(id.slice(parent.length + 1));
}

// Graph may return a bare comment ID. For those the controller binds the ID to the
// selected Page and post in a signed reference issued only from that post's edge.
function commentOf(id: unknown, postId: string): id is string {
  return facebookId(id) || childOf(id, postId) || childOf(id, postId.split('_')[1]);
}

function contentCursor(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 2000 && /^[A-Za-z0-9_+/=-]+$/.test(value);
}

function contentFields(row: GraphResult) {
  if (typeof row.created_time !== 'string' || !Number.isFinite(Date.parse(row.created_time))) throw new FacebookFailure(0);
  return {
    message: typeof row.message === 'string' ? row.message : '',
    createdTime: new Date(row.created_time).toISOString(),
  };
}

function permalink(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || !['www.facebook.com', 'facebook.com', 'm.facebook.com'].includes(url.hostname)
        || url.username || url.password || url.port) return null;
    // Keep identifiers for permalink.php and photo.php, discard tracking or credential parameters.
    for (const key of [...url.searchParams.keys()]) {
      if (!['id', 'story_fbid', 'fbid', 'v', 'set'].includes(key)) url.searchParams.delete(key);
    }
    url.hash = '';
    return url.toString();
  } catch {
    return null;
  }
}

async function readResponse(response: Response): Promise<GraphResult> {
  if (!response.body) throw new FacebookFailure(0, true);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > 1_048_576) {
        await reader.cancel();
        throw new FacebookFailure(0, true);
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  // Node 24 supplies the original spelling of large numeric IDs before precision is lost.
  const result = JSON.parse(Buffer.concat(chunks).toString('utf8'), function (this: unknown, key, value, context?: { source?: string }) {
    // debug_token can also return granular_scopes[].target_ids as an array of integers.
    if (typeof value !== 'number' || (!Array.isArray(this) && !['id', 'user_id', 'profile_id', 'recipient_id', 'app_id'].includes(key))) return value;
    if (context?.source && /^\d+$/.test(context.source)) return context.source;
    if (Number.isSafeInteger(value)) return String(value);
    throw new FacebookFailure(0, true);
  });
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new FacebookFailure(0, true);
  return result;
}

@Injectable()
export class FacebookProvider {
  // App Review covers reads only. Older test tokens may still have write scopes.
  // A future approval also needs a corresponding grant on the selected Page.
  contentCapabilities() {
    return { canPublishPosts: false, canReplyToComments: false };
  }

  configured(content = false): boolean {
    const { META_APP_ID, META_APP_SECRET, META_GRAPH_API_VERSION, WEB_ORIGIN } = process.env;
    const config = content ? process.env.META_FACEBOOK_CONTENT_CONFIG_ID : process.env.META_FACEBOOK_CONFIG_ID;
    if (!facebookId(META_APP_ID) || !META_APP_SECRET || !facebookId(config)
        || (content && config === process.env.META_FACEBOOK_CONFIG_ID)
        || !/^v\d{2,3}\.\d+$/.test(META_GRAPH_API_VERSION || '') || !WEB_ORIGIN) return false;
    try {
      const origin = new URL(WEB_ORIGIN);
      return origin.protocol === 'https:' && origin.origin === WEB_ORIGIN;
    } catch {
      return false;
    }
  }

  private configuration(content = false) {
    if (!this.configured(content)) {
      throw new ServiceUnavailableException(content ? 'Facebook Page content is not available yet.' : 'Messenger connections are not available yet.');
    }
    return {
      app: process.env.META_APP_ID!,
      secret: process.env.META_APP_SECRET!,
      version: process.env.META_GRAPH_API_VERSION!,
      config: content ? process.env.META_FACEBOOK_CONTENT_CONFIG_ID! : process.env.META_FACEBOOK_CONFIG_ID!,
      redirect: process.env.WEB_ORIGIN + '/facebook/callback',
    };
  }

  authorizationUrl(state: string, content = false): string {
    const config = this.configuration(content);
    const url = new URL(`https://www.facebook.com/${config.version}/dialog/oauth`);
    url.search = new URLSearchParams({
      client_id: config.app,
      config_id: config.config,
      redirect_uri: config.redirect,
      response_type: 'code',
      display: 'popup',
      state,
    }).toString();
    return url.toString();
  }

  private async graph(path: string, { content, token, query, body, deadline }: GraphOptions): Promise<GraphResult> {
    const config = this.configuration(content);
    const url = new URL(`https://graph.facebook.com/${config.version}/${path}`);
    url.search = new URLSearchParams(query).toString();
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token !== undefined) {
      headers.Authorization = 'Bearer ' + token;
      url.searchParams.set('appsecret_proof', createHmac('sha256', config.secret).update(token).digest('hex'));
    }
    const timeout = deadline ? Math.min(15_000, deadline - Date.now()) : 15_000;
    if (timeout <= 0) throw new FacebookFailure(0);
    let response: Response;
    let result: GraphResult;
    try {
      response = await fetch(url, {
        headers,
        method: body ? 'POST' : 'GET',
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeout),
        redirect: 'error',
      });
      result = await readResponse(response);
    } catch {
      // OAuth exchange and token inspection URLs contain secrets. Never forward the URL or raw error.
      throw new FacebookFailure(0, true);
    }
    if (!response.ok || result.error) {
      const error = result.error as GraphResult | undefined;
      const code = typeof error?.code === 'number' && Number.isSafeInteger(error.code) ? error.code : response.status;
      throw new FacebookFailure(code, response.status >= 500 || response.status === 429 || error?.is_transient === true);
    }
    return result;
  }

  private async inspect(token: string, type: 'USER' | 'PAGE', deadline: number, content: boolean) {
    const config = this.configuration(content);
    const result = await this.graph('debug_token', {
      content,
      query: { input_token: token },
      token: config.app + '|' + config.secret,
      deadline,
    });
    const metadata = result.data as GraphResult | undefined;
    const scopes = metadata?.scopes;
    const required = content
      ? (type === 'USER' ? contentUserPermissions : contentPagePermissions)
      : (type === 'USER' ? userPermissions : pagePermissions);
    if (metadata?.app_id !== config.app || metadata.type !== type || metadata.is_valid !== true
        || !facebookId(metadata.user_id) || !Array.isArray(scopes) || !required.every(scope => scopes.includes(scope))) {
      throw new BadRequestException(content
        ? 'Facebook did not grant content access. Check your Page permissions and reconnect.'
        : 'Facebook did not grant Messenger access. Check your Page permissions and reconnect.');
    }
    return { user_id: metadata.user_id, expires_at: expiry(metadata), metadata };
  }

  private async pages(token: string, metadata: GraphResult, deadline: number, content: boolean, selected?: string): Promise<PageChoice[]> {
    const pages = new Map<string, PageChoice>();
    const eligible = content ? canReadComments : canManageMessages;
    const cursors = new Set<string>();
    let after = '';
    for (let page = 0; page < 5; page++) {
      const result = await this.graph('me/accounts', {
        content,
        token,
        deadline,
        query: {
          fields: selected ? 'id,name,tasks,access_token' : 'id,name,tasks',
          limit: '100',
          ...(after ? { after } : {}),
        },
      });
      if (!Array.isArray(result.data)) throw new FacebookFailure(0);
      for (const row of result.data) {
        if (!facebookId(row?.id) || !eligible(row.tasks) || !grantedForPage(metadata, row.id, content)) continue;
        if (typeof row.name !== 'string' || !row.name.trim() || row.name.length > 300) throw new FacebookFailure(0);
        if (selected) {
          if (row.id !== selected) continue;
          if (!validToken(row.access_token)) throw new FacebookFailure(0);
          return [{ id: row.id, name: row.name, token: row.access_token }];
        }
        pages.set(row.id, { id: row.id, name: row.name });
        if (pages.size > 100) throw new BadRequestException('Choose fewer Pages in Facebook and try again.');
      }
      const paging = result.paging as { next?: unknown; cursors?: { after?: unknown } } | undefined;
      if (!paging?.next) return [...pages.values()];
      // Page URLs can contain tokens. Reconstruct the request with only the cursor on the fixed Graph host.
      const next = paging.cursors?.after;
      if (typeof next !== 'string' || !next || next.length > 4096 || cursors.has(next)) throw new FacebookFailure(0);
      cursors.add(next);
      after = next;
    }
    throw new BadRequestException('Choose fewer Pages in Facebook and try again.');
  }

  async exchange(code: string, content = false) {
    const config = this.configuration(content);
    const deadline = Date.now() + 45_000;
    const client = { client_id: config.app, client_secret: config.secret };
    const exchanged = await this.graph('oauth/access_token', {
      content,
      query: { ...client, code, redirect_uri: config.redirect },
      deadline,
    });
    let token = exchanged.access_token;
    if (!validToken(token)) throw new FacebookFailure(0);
    // Page tokens derived from short-lived user grants otherwise expire within hours.
    if (typeof exchanged.expires_in !== 'number' || exchanged.expires_in < 86_400) {
      const extended = await this.graph('oauth/access_token', {
        content,
        query: { ...client, grant_type: 'fb_exchange_token', fb_exchange_token: token },
        deadline,
      });
      token = extended.access_token;
      if (!validToken(token)) throw new FacebookFailure(0);
    }
    const { user_id, expires_at, metadata } = await this.inspect(token, 'USER', deadline, content);
    const pages = await this.pages(token, metadata, deadline, content);
    if (!pages.length) {
      throw new BadRequestException(content
        ? 'Choose a Facebook Page where you can moderate comments.'
        : 'Choose a Facebook Page where you can manage messages and moderate activity.');
    }
    return { token, user_id, expires_at, pages };
  }

  async selectPage(userToken: string, pageId: string, userId: string, content = false) {
    if (!facebookId(pageId) || !facebookId(userId) || !validToken(userToken)) throw new FacebookFailure(0);
    const deadline = Date.now() + 30_000;
    const user = await this.inspect(userToken, 'USER', deadline, content);
    if (user.user_id !== userId) throw new BadRequestException('Facebook authorization changed. Connect again.');
    const [page] = await this.pages(userToken, user.metadata, deadline, content, pageId);
    if (!page?.token) throw new BadRequestException('Facebook no longer shares this Page. Connect again.');
    const grant = await this.inspect(page.token, 'PAGE', deadline, content);
    if (grant.user_id !== userId || grant.metadata.profile_id !== pageId || !grantedForPage(grant.metadata, pageId, content)) {
      throw new BadRequestException('Facebook did not authorize this Page. Connect again.');
    }
    return { id: page.id, name: page.name, token: page.token, expires_at: grant.expires_at };
  }

  async subscribe(token: string, pageId: string): Promise<void> {
    if (!facebookId(pageId) || !validToken(token)) throw new FacebookFailure(0);
    const result = await this.graph(`${pageId}/subscribed_apps`, { token, body: { subscribed_fields: 'messages' } });
    if (result.success !== true) throw new FacebookFailure(0);
  }

  // A signed inbound message binds the sender to one Page. Ask only for the
  // participants of that message, never for an arbitrary Facebook profile.
  async senderName(token: string, pageId: string, participant: string, mid: string, deadline: number): Promise<string | null> {
    if (!validToken(token) || !facebookId(pageId) || !facebookId(participant) || pageId === participant ||
        !facebookMessageId(mid) || !/^[A-Za-z0-9_-][A-Za-z0-9_.:+/=-]*$/.test(mid)) return null;
    const result = await this.graph(encodeURIComponent(mid), {
      token, deadline, query: { fields: 'id,from{id,name},to{id}' },
    });
    const sender = result.from as GraphResult | undefined;
    const recipients = (result.to as GraphResult | undefined)?.data;
    if (result.id !== mid || sender?.id !== participant || !Array.isArray(recipients) ||
        recipients.length !== 1 || recipients[0]?.id !== pageId || typeof sender.name !== 'string') return null;
    const name = sender.name.trim().normalize('NFC');
    if (!name || name.length > 300 || /[\p{Cc}\p{Cs}\u2028-\u202e\u2066-\u2069]/u.test(name) ||
        name.includes(token) || name === participant || name === `Facebook user ${participant}`) return null;
    return name;
  }

  private async contentList(token: string, path: string, query: Record<string, string>, after?: string) {
    if (!validToken(token) || (after !== undefined && after !== '' && !contentCursor(after))) throw new FacebookFailure(0);
    const result = await this.graph(path, {
      token, content: true, query: { ...query, limit: '25', ...(after ? { after } : {}) },
    });
    if (!Array.isArray(result.data) || result.data.length > 25
        || result.data.some(row => !row || typeof row !== 'object' || Array.isArray(row))) throw new FacebookFailure(0);
    const paging = result.paging as { next?: unknown; cursors?: { after?: unknown } } | undefined;
    const cursor = paging?.cursors?.after;
    // Graph's next URL can include Page credentials. Never follow it or send it to a client.
    const next = paging?.next && contentCursor(cursor) && cursor !== after && !cursor.includes(token) ? cursor : null;
    return { data: result.data as GraphResult[], after: next };
  }

  async posts(token: string, pageId: string, after?: string) {
    if (!facebookId(pageId)) throw new FacebookFailure(0);
    const result = await this.contentList(token, `${pageId}/published_posts`, {
      fields: 'id,message,created_time,permalink_url',
    }, after);
    const rows = result.data.map(row => {
      if (!childOf(row.id, pageId)) throw new FacebookFailure(0);
      return { id: row.id, ...contentFields(row), permalink: permalink(row.permalink_url) };
    });
    return { rows, after: result.after };
  }

  async comments(token: string, pageId: string, postId: string, after?: string) {
    if (!facebookId(pageId) || !childOf(postId, pageId)) throw new FacebookFailure(0);
    const result = await this.contentList(token, `${postId}/comments`, {
      fields: 'id,message,created_time,from{name}', filter: 'toplevel',
    }, after);
    const rows = result.data.map(row => {
      if (!commentOf(row.id, postId)) throw new FacebookFailure(0);
      const name = (row.from as GraphResult | undefined)?.name;
      const author = typeof name === 'string' && name.trim() && name.length <= 300 ? name : null;
      return { id: row.id, ...contentFields(row), author };
    });
    return { rows, after: result.after };
  }

  async replyComment(token: string, pageId: string, postId: string, commentId: string, message: string): Promise<string> {
    if (!this.contentCapabilities().canReplyToComments) throw new FacebookFailure(10);
    if (!validToken(token) || !facebookId(pageId) || !childOf(postId, pageId) || !commentOf(commentId, postId)
        || typeof message !== 'string' || !message.trim() || message.length > 2000) throw new FacebookFailure(0);
    const { id } = await this.graph(`${commentId}/comments`, { token, content: true, body: { message } });
    const parent = commentId.slice(commentId.lastIndexOf('_') + 1);
    if ((!commentOf(id, postId) && !childOf(id, parent)) || id === commentId) throw new FacebookFailure(0, true);
    return id;
  }

  async publishPhoto(token: string, pageId: string, photoUrl: string, caption: string): Promise<string> {
    if (!this.contentCapabilities().canPublishPosts) throw new FacebookFailure(10);
    if (!validToken(token) || !facebookId(pageId) || typeof caption !== 'string' || caption.length > 2200) {
      throw new FacebookFailure(0);
    }
    const result = await this.graph(`${pageId}/photos`, {
      token, content: true, body: { url: publicPhotoUrl(photoUrl), caption, published: true },
    });
    if (childOf(result.post_id, pageId)) return result.post_id;
    if (result.post_id == null && facebookId(result.id)) return result.id;
    throw new FacebookFailure(0, true);
  }

  async send(token: string, pageId: string, recipient: string, text: string): Promise<string> {
    if (!validToken(token) || !facebookId(pageId) || !facebookId(recipient) || pageId === recipient
        || typeof text !== 'string' || !text.trim() || text.length > 2000) throw new FacebookFailure(0);
    const result = await this.graph(`${pageId}/messages`, {
      token,
      body: { messaging_type: 'RESPONSE', recipient: { id: recipient }, message: { text } },
    });
    if (result.recipient_id !== recipient || !facebookMessageId(result.message_id)) throw new FacebookFailure(0, true);
    return result.message_id;
  }
}
