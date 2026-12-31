import {
  BadGatewayException, BadRequestException, Body, Controller, Delete, ForbiddenException,
  Get, Header, Headers, HttpCode, NotFoundException, Param, Post, Query, Req,
  ServiceUnavailableException, UnauthorizedException,
} from '@nestjs/common';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { validId } from './attachment-rules';
import { Database } from './database';
import { FacebookFailure, FacebookProvider, type FacebookPage } from './facebook-provider';
import {
  facebookEvents, facebookId, openFacebookPendingToken, openFacebookToken,
  sealFacebookPendingToken, sealFacebookToken, stateHash, validWebhook,
} from './facebook-rules';
import { FacebookStore } from './facebook-store';
import { linkedContacts, requireContact } from './records';

type NameClaim = {
  thread: string;
  connection: string;
  authorization_id: string;
  page_id: string;
  participant: string;
  message_id: string;
  encrypted_token: string;
};

function recordId(value: unknown) {
  if (typeof value !== 'string' || !validId(value)) throw new BadRequestException('Invalid record ID');
  return value.toLowerCase();
}

function pageIndex(value: unknown) {
  if (value === undefined) return 0;
  if (typeof value !== 'string' || !/^\d{1,6}$/.test(value)) throw new BadRequestException('Invalid page');
  return Number(value);
}

function replyOpen(row: { connection_id: string; last_inbound_at: string | null }, active: Set<string>) {
  return active.has(row.connection_id) && !!row.last_inbound_at &&
    Date.parse(row.last_inbound_at) > Date.now() - 86_400_000;
}

@Controller('v1/facebook/:workspace')
export class FacebookController {
  constructor(
    private readonly store: FacebookStore,
    private readonly provider: FacebookProvider,
    private readonly db: Database,
  ) {}

  private async ready() {
    if (!this.provider.configured() || !await this.store.ready()) {
      throw new ServiceUnavailableException('Messenger connections are not available yet.');
    }
  }

  private async active(workspace: string, user: string): Promise<Set<string>> {
    if (!this.provider.configured() || !process.env.SUPABASE_FACEBOOK_SECRET_KEY) return new Set();
    return new Set(await this.store.server('active', { workspace, user }));
  }

  @Get('configuration')
  @Header('Cache-Control', 'private, no-store')
  async configuration(@Param('workspace') workspace: string, @Headers('authorization') auth?: string) {
    const { client, user, role } = await this.store.access(workspace, auth);
    const [result, storageReady] = await Promise.all([
      client.from('channel_connections').select('*').eq('workspace_id', workspace)
        .eq('channel', 'Facebook').order('created_at').limit(100),
      this.store.ready(),
    ]);
    this.db.check(result.error);
    const rows = result.data || [];
    // Previously imported threads are readable under the user's RLS policy
    // even if the server can no longer access Meta or decrypt credentials.
    const schemaReady = storageReady || rows.length > 0;
    const enabled = storageReady && this.provider.configured();
    const active = enabled && rows.length ? await this.active(workspace, user.id) : new Set<string>();
    const content = new Set<string>();
    let contentEnabled = false;
    if (enabled && process.env.META_FACEBOOK_CONTENT_CONFIG_ID && this.provider.configured(true)) {
      try {
        const ids: string[] = await this.store.content('active', {workspace, user: user.id});
        for (const id of ids) content.add(id);
        contentEnabled = true;
      } catch {
        // A missing content migration should never interrupt Messenger.
      }
    }
    const capabilities = this.provider.contentCapabilities();
    const connections = rows.map(row => {
      const connection = enabled && row.status === 'connected' && !active.has(row.id)
        ? { ...row, status: 'reauthorize' } : row;
      if (!contentEnabled) return connection;
      const contentConnected = connection.status === 'connected' && content.has(row.id);
      return {
        ...connection, contentConnected,
        canPublishPosts: contentConnected && role === 'owner' && capabilities.canPublishPosts,
        canReplyToComments: contentConnected && (role === 'owner' || role === 'member') && capabilities.canReplyToComments,
      };
    });
    return { enabled, schemaReady, role, connections, ...(contentEnabled ? {contentEnabled} : {}) };
  }

  @Post('signup')
  @Header('Cache-Control', 'private, no-store')
  async begin(@Param('workspace') workspace: string, @Headers('authorization') auth?: string) {
    const { user } = await this.store.access(workspace, auth, 'owner');
    await this.ready();
    const state = randomBytes(32).toString('hex');
    await this.store.server('begin', { workspace, user: user.id, state_hash: stateHash(state) });
    return { state, url: this.provider.authorizationUrl(state), expiresIn: 600 };
  }

  @Post('connect')
  @Header('Cache-Control', 'private, no-store')
  async connect(@Param('workspace') workspace: string, @Body() body: { state?: unknown; code?: unknown },
    @Headers('authorization') auth?: string) {
    const { user } = await this.store.access(workspace, auth, 'owner');
    const { state, code } = body || {};
    if (typeof state !== 'string' || !/^[0-9a-f]{64}$/.test(state) ||
        typeof code !== 'string' || !code || code.length > 10000 || /\s/.test(code)) {
      throw new BadRequestException('Start the Facebook connection again.');
    }
    await this.ready();
    const attempt = { workspace, user: user.id, state_hash: stateHash(state) };
    await this.store.server('consume', attempt);
    try {
      const grant = await this.provider.exchange(code);
      const selectionId = randomUUID();
      const pages = grant.pages.map(({ id, name }) => ({ id, name }));
      const pending = await this.store.server('prepare', {
        ...attempt, selection_id: selectionId, provider_user_id: grant.user_id, pages,
        expires_at: grant.expires_at,
        encrypted_token: sealFacebookPendingToken(grant.token, this.store.key(), workspace.toLowerCase(), selectionId),
      });
      const expiresIn = Math.floor((Date.parse(pending.selection_expires_at) - Date.now()) / 1000);
      if (!(expiresIn > 0)) throw new BadRequestException('The Page selection expired. Connect Facebook again.');
      return { selectionId, pages, expiresIn: Math.min(600, expiresIn) };
    } catch (error) {
      if (error instanceof FacebookFailure) throw new BadGatewayException('Facebook could not load your Pages. Please try again.');
      throw error;
    }
  }

  @Post('select')
  @Header('Cache-Control', 'private, no-store')
  async select(@Param('workspace') workspace: string, @Body() body: { selectionId?: unknown; pageId?: unknown },
    @Headers('authorization') auth?: string) {
    const { user } = await this.store.access(workspace, auth, 'owner');
    const selection = recordId(body?.selectionId);
    const pageId = body?.pageId;
    if (!facebookId(pageId)) throw new BadRequestException('Choose a Facebook Page.');
    await this.ready();
    const owner = { workspace, user: user.id };
    const grant = await this.store.server('selection', { ...owner, selection });
    if (!grant?.pages.some((page: FacebookPage) => page.id === pageId)) {
      throw new BadRequestException('The Page selection expired. Connect Facebook again.');
    }
    const key = this.store.key();
    const authorization = randomUUID();
    let connection: string | undefined;
    try {
      const userToken = openFacebookPendingToken(grant.encrypted_token, key, workspace.toLowerCase(), selection);
      const page = await this.provider.selectPage(userToken, pageId, grant.provider_user_id);
      // Reserve the Page before changing Meta subscriptions. The same authorization
      // must still be current at activation and when cleaning up a failed attempt.
      const bound = await this.store.server('bind', {
        ...owner, selection, page_id: pageId, authorization_id: authorization, expires_at: page.expires_at,
        encrypted_token: sealFacebookToken(page.token, key, workspace.toLowerCase(), pageId),
      });
      if (!bound) throw new BadRequestException('The Page selection expired. Connect Facebook again.');
      connection = recordId(bound.id);
      await this.provider.subscribe(page.token, pageId);
      await this.store.server('activate', { ...owner, connection, authorization_id: authorization });
      return { id: connection };
    } catch (error) {
      if (connection) await this.store.server('reauthorize', { workspace, connection, authorization_id: authorization });
      if (error instanceof FacebookFailure) throw new BadGatewayException('Facebook could not enable Page messages. Please reconnect.');
      throw error;
    }
  }

  @Delete('connections/:connection')
  async disconnect(@Param('workspace') workspace: string, @Param('connection') connection: string,
    @Headers('authorization') auth?: string) {
    const { user } = await this.store.access(workspace, auth, 'owner');
    await this.store.server('disconnect', { workspace, user: user.id, connection: recordId(connection) });
    return { disconnected: true };
  }

  @Post('contact-names')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async contactNames(@Param('workspace') workspace: string, @Body() body: { threads?: unknown },
    @Headers('authorization') auth?: string) {
    const { user } = await this.store.access(workspace, auth, 'write');
    if (!Array.isArray(body?.threads) || !body.threads.length || body.threads.length > 25) {
      throw new BadRequestException('Choose up to 25 Messenger conversations.');
    }
    const threads = [...new Set(body.threads.map(recordId))];
    const actor = { workspace: workspace.toLowerCase(), user: user.id };
    if (!this.provider.configured()) return { updated: 0 };
    const key = this.store.key();
    // The browser supplies only local IDs. The database selects the inbound
    // message and current Page grant and suppresses repeated attempts.
    const claims: NameClaim[] = await this.store.contactNames('claim', { ...actor, threads });
    const profiles: (Omit<NameClaim, 'encrypted_token'> & { name: string })[] = [];
    const deadline = Date.now() + 8000;
    for (let i = 0; i < claims.length && Date.now() < deadline; i += 4) {
      await Promise.all(claims.slice(i, i + 4).map(async claim => {
        const { thread, connection, authorization_id, page_id, participant, message_id } = claim;
        if (!threads.includes(thread)) return;
        try {
          const token = openFacebookToken(claim.encrypted_token, key, actor.workspace, page_id);
          const name = await this.provider.senderName(token, page_id, participant, message_id, deadline);
          if (name) profiles.push({ thread, connection, authorization_id, page_id, participant, message_id, name });
        } catch {
          // Missing or unavailable sender metadata must never disable a Page
          // or interrupt another conversation, delivery, or the webhook.
        }
      }));
    }
    if (!profiles.length) return { updated: 0 };
    const { updated } = await this.store.contactNames('apply', { ...actor, profiles });
    return { updated };
  }

  @Get('conversations')
  @Header('Cache-Control', 'private, no-store')
  async conversations(@Param('workspace') workspace: string, @Query('contact') contact: string | undefined,
    @Query('page') value: unknown, @Headers('authorization') auth?: string) {
    const { client, user } = await this.store.access(workspace, auth);
    const page = pageIndex(value);
    if (contact !== undefined) await requireContact(client, this.db, workspace, recordId(contact));
    let query = client.from('conversations').select('*,channel_connections!inner(channel,status)', { count: 'exact' })
      .eq('workspace_id', workspace).eq('channel_connections.channel', 'Facebook').not('external_participant', 'is', null);
    if (contact) query = query.eq('contact_id', contact);
    const { data, count, error } = await query.order('last_inbound_at', { ascending: false }).order('id')
      .range(page * 25, page * 25 + 24);
    this.db.check(error);
    const threads = data || [];
    const [contacts, active] = await Promise.all([
      linkedContacts(client, this.db, workspace, threads.map(row => row.contact_id)),
      threads.length ? this.active(workspace, user.id) : new Set<string>(),
    ]);
    const rows = threads.map(row => ({ ...row, contact: contacts[row.contact_id] || null, canReply: replyOpen(row, active) }));
    return { rows, total: count || 0, page, pageSize: 25 };
  }

  @Get('conversations/:thread/messages')
  @Header('Cache-Control', 'private, no-store')
  async messages(@Param('workspace') workspace: string, @Param('thread') thread: string,
    @Query('page') value: unknown, @Headers('authorization') auth?: string) {
    const { client, user } = await this.store.access(workspace, auth);
    const page = pageIndex(value);
    const conversation = await client.from('conversations')
      .select('connection_id,last_inbound_at,channel_connections!inner(channel)')
      .eq('workspace_id', workspace).eq('channel_connections.channel', 'Facebook')
      .eq('id', recordId(thread)).maybeSingle();
    this.db.check(conversation.error);
    if (!conversation.data) throw new NotFoundException('Conversation not found');
    const [result, active] = await Promise.all([
      client.from('messages').select('*', { count: 'exact' }).eq('workspace_id', workspace).eq('conversation_id', thread)
        .order('created_at', { ascending: false }).order('id').range(page * 50, page * 50 + 49),
      this.active(workspace, user.id),
    ]);
    this.db.check(result.error);
    return {
      rows: (result.data || []).reverse(), total: result.count || 0, page, pageSize: 50,
      canReply: replyOpen(conversation.data, active),
    };
  }

  @Post('conversations/:thread/messages')
  async send(@Param('workspace') workspace: string, @Param('thread') thread: string,
    @Body() body: { requestId?: unknown; body?: unknown }, @Headers('authorization') auth?: string) {
    const { user } = await this.store.access(workspace, auth, 'write');
    const content = typeof body?.body === 'string' ? body.body.trim() : '';
    if (!content || content.length > 2000 || content.includes('\0')) {
      throw new BadRequestException('Enter a reply of up to 2,000 characters.');
    }
    await this.ready();
    const claim = await this.store.server('prepare_send', {
      workspace, user: user.id, thread: recordId(thread), request_id: recordId(body.requestId), body: content,
    });
    if (!claim.created) return claim.message;
    const identity = { workspace, connection: claim.connection_id, authorization_id: claim.authorization_id };
    const result = { workspace, message: claim.message.id };
    let providerId: string;
    try {
      const credential = await this.store.server('credential', identity);
      if (!credential || credential.authorization_id !== claim.authorization_id || credential.page_id !== claim.page_id) {
        throw new ForbiddenException('Messenger authorization changed.');
      }
      const token = openFacebookToken(credential.encrypted_token, this.store.key(), workspace.toLowerCase(), claim.page_id);
      await this.store.access(workspace, auth, 'write');
      providerId = await this.provider.send(token, claim.page_id, claim.recipient, content);
    } catch (error) {
      const failure = error instanceof FacebookFailure ? error : null;
      const saved = await this.store.server('sent', {
        ...result, status: failure?.uncertain ? 'unknown' : 'failed',
        error_code: failure ? String(failure.code) : 'connection_unavailable',
      });
      if (failure?.code === 190) await this.store.server('reauthorize', identity);
      return saved;
    }
    // Persist separately so that a storage outage after provider acceptance can
    // never be mistaken for a rejection and trigger a duplicate send.
    return this.store.server('sent', { ...result, status: 'accepted', provider_id: providerId });
  }
}

@Controller('v1/meta/facebook')
export class FacebookWebhookController {
  constructor(private readonly store: FacebookStore) {}

  @Get()
  @Header('Content-Type', 'text/plain; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  verify(@Query('hub.mode') mode: unknown, @Query('hub.verify_token') received: unknown,
    @Query('hub.challenge') challenge: unknown) {
    const expected = process.env.FACEBOOK_WEBHOOK_VERIFY_TOKEN;
    if (!expected) throw new ServiceUnavailableException('Messenger is not configured.');
    if (mode !== 'subscribe' || typeof received !== 'string' || Buffer.byteLength(received) !== Buffer.byteLength(expected) ||
        !timingSafeEqual(Buffer.from(received), Buffer.from(expected)) ||
        typeof challenge !== 'string' || !/^\d{1,2000}$/.test(challenge)) {
      throw new ForbiddenException('Verification failed');
    }
    return challenge;
  }

  @Post()
  @HttpCode(200)
  async webhook(@Req() request: { rawBody?: Buffer }, @Headers('x-hub-signature-256') signature: unknown,
    @Body() body: unknown) {
    if (!request.rawBody || !validWebhook(request.rawBody, signature, process.env.META_APP_SECRET || '')) {
      throw new UnauthorizedException('Invalid webhook signature');
    }
    let events;
    try {
      events = facebookEvents(body);
    } catch {
      throw new BadRequestException('Invalid Messenger event');
    }
    if (events.length) await this.store.server('inbound', { events });
    return { received: true };
  }
}
