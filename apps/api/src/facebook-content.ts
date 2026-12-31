import {
  BadGatewayException, BadRequestException, Body, Controller, Delete, ForbiddenException,
  Get, Header, Headers, HttpException, Param, Post, Query, ServiceUnavailableException,
} from '@nestjs/common';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { validId } from './attachment-rules';
import { FacebookFailure, FacebookProvider } from './facebook-provider';
import { facebookId, openFacebookContent, sealFacebookContent, stateHash } from './facebook-rules';
import { FacebookStore } from './facebook-store';
import { contentFingerprint, contentText, publicPhotoUrl } from './instagram-content-rules';

type Route = {workspace: string; connection: string};
type Actor = Route & {user: string};
type Context = {actor: Actor & {authorization_id: string}; page: string; token: string};
type Input = Record<string, unknown>;
type Operation = {id: string; kind: string; status: string; updated_at: string; provider_id?: string};

function uuid(value: unknown) {
  if (typeof value !== 'string' || !validId(value)) throw new BadRequestException('Invalid record ID');
  return value.toLowerCase();
}

function cursor(value: unknown) {
  if (value == null || value === '') return undefined;
  if (typeof value !== 'string' || value.length > 2000 || !/^[A-Za-z0-9_+/=-]+$/.test(value)) {
    throw new BadRequestException('Invalid page cursor');
  }
  return value;
}

function view({id, kind, status, updated_at, provider_id}: Operation) {
  const stale = status === 'sending' && Date.parse(updated_at) < Date.now() - 120_000;
  return {id, kind, status: stale ? 'unknown' : status, updated_at, provider_id};
}

@Controller('v1/facebook/:workspace/connections/:connection')
export class FacebookContentController {
  constructor(private readonly store: FacebookStore, private readonly provider: FacebookProvider) {}

  private async actor(route: Route, auth: string | undefined, role: 'read' | 'write' | 'owner') {
    const workspace = uuid(route.workspace), connection = uuid(route.connection);
    const {user} = await this.store.access(workspace, auth, role);
    return {workspace, connection, user: user.id};
  }

  private enabled() {
    if (!this.provider.configured(true)) throw new ServiceUnavailableException('Facebook Page content is not available yet.');
  }

  private async context(route: Route, auth: string | undefined, action: 'read' | 'reply' | 'photo' = 'read'): Promise<Context> {
    const actor = await this.actor(route, auth, action === 'photo' ? 'owner' : action === 'reply' ? 'write' : 'read');
    this.enabled();
    // Reject unsupported actions before accessing the Page token or claiming an operation.
    if (action === 'photo' && !this.provider.contentCapabilities().canPublishPosts) {
      throw new ForbiddenException('Publishing Facebook posts is unavailable. Publish directly on Facebook.');
    }
    if (action === 'reply' && !this.provider.contentCapabilities().canReplyToComments) {
      throw new ForbiddenException('Public replies are unavailable. Reply directly on Facebook.');
    }
    const grant = await this.store.content('context', actor);
    if (!facebookId(grant?.page_id)) throw new ForbiddenException('Reconnect Facebook posts and comments.');
    return {
      actor: {...actor, authorization_id: uuid(grant.authorization_id)},
      page: grant.page_id,
      token: openFacebookContent(grant.encrypted_token, this.store.key(), actor.workspace, grant.page_id),
    };
  }

  @Post('content/signup')
  @Header('Cache-Control', 'private, no-store')
  async signup(@Param() route: Route, @Headers('authorization') auth?: string) {
    const actor = await this.actor(route, auth, 'owner');
    this.enabled();
    const state = randomBytes(32).toString('hex');
    await this.store.content('begin', {...actor, state_hash: stateHash(state)});
    return {state, url: this.provider.authorizationUrl(state, true), expiresIn: 600};
  }

  @Post('content/connect')
  @Header('Cache-Control', 'private, no-store')
  async connect(@Param() route: Route, @Body() body: Input, @Headers('authorization') auth?: string) {
    const actor = await this.actor(route, auth, 'owner');
    this.enabled();
    const {code, state} = body ?? {};
    if (typeof state !== 'string' || !/^[0-9a-f]{64}$/.test(state) ||
        typeof code !== 'string' || !code || /\s/.test(code) || code.length > 10000) {
      throw new BadRequestException('Start the Facebook connection again.');
    }
    const attempt = {...actor, state_hash: stateHash(state)};
    const bound = await this.store.content('consume', attempt);
    if (!facebookId(bound?.page_id)) throw new BadRequestException('Start the Facebook connection again.');
    try {
      const user = await this.provider.exchange(code, true);
      if (!user.pages.some(p => p.id === bound.page_id)) {
        throw new BadRequestException('Share the same Facebook Page selected in Touchlumo.');
      }
      const page = await this.provider.selectPage(user.token, bound.page_id, user.user_id, true);
      if (page.id !== bound.page_id) throw new ForbiddenException('Facebook authorization changed. Connect again.');
      await this.store.content('bind', {
        ...attempt, authorization_id: uuid(bound.authorization_id), page_id: page.id,
        provider_user_id: user.user_id, expires_at: page.expires_at,
        encrypted_token: sealFacebookContent(page.token, this.store.key(), actor.workspace, page.id),
      });
      return {contentConnected: true};
    } catch (error) {
      if (error instanceof FacebookFailure) throw new BadGatewayException('Facebook could not enable posts and comments.');
      throw error;
    }
  }

  @Delete('content')
  async disconnect(@Param() route: Route, @Headers('authorization') auth?: string) {
    await this.store.content('disconnect', await this.actor(route, auth, 'owner'));
    return {contentConnected: false};
  }

  // Only items returned in this workspace for the current Page and grant can be
  // opened or replied to. A browser-supplied Graph object ID alone is never enough.
  private reference(ctx: Context, post: string, comment = '', until = Date.now() + 600_000) {
    const payload = JSON.stringify(['facebook-content', ctx.actor, ctx.page, post, comment, until]);
    return until + '.' + createHmac('sha256', this.store.key()).update(payload).digest('base64url');
  }

  private check(ctx: Context, ref: unknown, post: unknown, comment: unknown = '') {
    if (typeof ref === 'string' && /^\d{13}\.[a-zA-Z0-9_-]{43}$/.test(ref) &&
        typeof post === 'string' && typeof comment === 'string') {
      const until = Number(ref.slice(0, 13));
      if (until > Date.now() && timingSafeEqual(Buffer.from(ref), Buffer.from(this.reference(ctx, post, comment, until)))) return;
    }
    throw new BadRequestException('Reload the Facebook post and comments before continuing.');
  }

  private async failure(ctx: Context, error: unknown): Promise<never> {
    if (!(error instanceof FacebookFailure)) throw error;
    if (error.code === 190) {
      await this.store.content('reauthorize', ctx.actor);
      throw new ForbiddenException('Reconnect Facebook posts and comments.');
    }
    if (error.code === 10 || error.code === 200) {
      throw new ForbiddenException('Facebook has not granted access to this content action.');
    }
    throw new BadGatewayException('Facebook could not load this content. Try again.');
  }

  @Get('posts')
  @Header('Cache-Control', 'private, no-store')
  async posts(@Param() route: Route, @Query('after') after: unknown, @Headers('authorization') auth?: string) {
    const ctx = await this.context(route, auth);
    try {
      const page = await this.provider.posts(ctx.token, ctx.page, cursor(after));
      return {after: page.after, rows: page.rows.map(row => ({...row, reference: this.reference(ctx, row.id)}))};
    } catch (error) { return this.failure(ctx, error); }
  }

  @Get('posts/:post/comments')
  @Header('Cache-Control', 'private, no-store')
  async comments(@Param() route: Route & {post: string}, @Query() query: Input, @Headers('authorization') auth?: string) {
    const ctx = await this.context(route, auth);
    this.check(ctx, query.reference, route.post);
    try {
      const page = await this.provider.comments(ctx.token, ctx.page, route.post, cursor(query.after));
      return {after: page.after, rows: page.rows.map(row => ({...row, reference: this.reference(ctx, route.post, row.id)}))};
    } catch (error) { return this.failure(ctx, error); }
  }

  @Get('operations')
  @Header('Cache-Control', 'private, no-store')
  async operations(@Param() route: Route, @Headers('authorization') auth?: string) {
    const ctx = await this.context(route, auth);
    const operations: Operation[] = await this.store.content('operations', ctx.actor);
    return {rows: operations.map(view)};
  }

  private async write(ctx: Context, requestId: unknown, kind: 'photo' | 'reply', data: string[], send: () => Promise<string>) {
    const request = uuid(requestId);
    const identity = {...ctx.actor, request};
    const claim = await this.store.content('claim', {...identity, kind, fingerprint: contentFingerprint([kind, ...data])});
    if (!claim.claimed) return view(claim.operation);
    let result: {status: string; provider_id?: string};
    try {
      await this.store.content('context', ctx.actor);
      result = {status: 'completed', provider_id: await send()};
    } catch (error) {
      const status = error instanceof FacebookFailure && !error.uncertain ? 'failed' : 'unknown';
      const op = await this.store.content('finish', {...identity, status});
      if (error instanceof FacebookFailure && error.code === 190) await this.store.content('reauthorize', ctx.actor);
      if (error instanceof HttpException) throw error;
      return view(op);
    }
    // If this save fails, preserve the claim. Never issue a second public write.
    return view(await this.store.content('finish', {...identity, ...result}));
  }

  @Post('posts/:post/comments/:comment/replies')
  async reply(@Param() route: Route & {post: string; comment: string}, @Body() body: Input, @Headers('authorization') auth?: string) {
    const ctx = await this.context(route, auth, 'reply');
    this.check(ctx, body?.reference, route.post, route.comment);
    const message = contentText(body?.message, 2000);
    if (body?.confirm !== true || message.includes('\0')) throw new BadRequestException('Confirm the public Facebook reply.');
    return this.write(ctx, body.requestId, 'reply', [route.post, route.comment, message],
      () => this.provider.replyComment(ctx.token, ctx.page, route.post, route.comment, message));
  }

  @Post('photos')
  async photo(@Param() route: Route, @Body() body: Input, @Headers('authorization') auth?: string) {
    const ctx = await this.context(route, auth, 'photo');
    const url = publicPhotoUrl(body?.photoUrl);
    const caption = contentText(body?.caption ?? '', 2200, true);
    if (body?.confirm !== true || caption.includes('\0')) throw new BadRequestException('Confirm the photo and caption before publishing.');
    return this.write(ctx, body.requestId, 'photo', [url, caption],
      () => this.provider.publishPhoto(ctx.token, ctx.page, url, caption));
  }
}
