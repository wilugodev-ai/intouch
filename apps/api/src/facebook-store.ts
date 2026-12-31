import {
  BadRequestException, ForbiddenException, HttpException, Injectable,
  NotFoundException, ServiceUnavailableException,
} from '@nestjs/common';
import { createClient } from '@supabase/supabase-js';
import { validId } from './attachment-rules';
import { Database } from './database';
import { tokenKey } from './facebook-rules';

@Injectable()
export class FacebookStore {
  constructor(private readonly db: Database) {}

  key() {
    try {
      return tokenKey(process.env.FACEBOOK_TOKEN_ENCRYPTION_KEY || '');
    } catch {
      throw new ServiceUnavailableException('Messenger credentials are unavailable.');
    }
  }

  async access(workspace: string, auth?: string, level: 'read' | 'write' | 'owner' = 'read') {
    if (!validId(workspace)) throw new BadRequestException('Invalid workspace');
    const { client, user } = await this.db.authenticated(auth);
    const { data, error } = await client.from('workspace_members').select('role')
      .eq('workspace_id', workspace).eq('user_id', user.id).maybeSingle();
    this.db.check(error);
    if (!data) throw new NotFoundException('Workspace not found');
    if ((level === 'owner' && data.role !== 'owner') ||
        (level === 'write' && !['owner', 'member'].includes(data.role))) {
      throw new ForbiddenException('Your workspace role does not allow this Messenger action.');
    }
    return { client, user, role: data.role };
  }

  async ready() {
    if (!process.env.FACEBOOK_WEBHOOK_VERIFY_TOKEN || !process.env.SUPABASE_FACEBOOK_SECRET_KEY) return false;
    try {
      this.key();
      return (await this.server('health'))?.ready === true;
    } catch {
      return false;
    }
  }

  // The parent Meta app has one callback for all channels. Older deployments
  // without the Messenger migration still need to process other channels.
  async revoke(userId: string) {
    if (process.env.SUPABASE_FACEBOOK_SECRET_KEY) {
      await this.server('deauthorize', { user_id: userId });
    }
  }

  async content(action: string, payload: Record<string, unknown> = {}) {
    return this.call('facebook_content_server', action, payload);
  }

  async server(action: string, payload: Record<string, unknown> = {}) {
    return this.call('facebook_server', action, payload);
  }

  async contactNames(action: 'claim' | 'apply', payload: Record<string, unknown>) {
    return this.call('facebook_contact_names', action, payload);
  }

  private async call(rpc: 'facebook_server' | 'facebook_content_server' | 'facebook_contact_names', action: string, payload: Record<string, unknown>) {
    const url = process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_FACEBOOK_SECRET_KEY;
    if (!url || !key) throw new ServiceUnavailableException('Messenger storage is unavailable.');
    const service = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data, error } = await service.rpc(rpc, { action, payload });
    if (!error) return data;
    if (rpc === 'facebook_content_server') {
      if (error.code === '42501') throw new ForbiddenException('Facebook content access is unavailable for this user.');
      if (error.code === '23505') throw new HttpException('This request was already used for a different action.', 409);
      if (error.code === '23514' && /limit/i.test(error.message)) {
        throw new HttpException('Please wait before posting to this Page again.', 429);
      }
      if (error.code === '23514') throw new BadRequestException('Facebook content access changed or expired. Reconnect the Page.');
      throw new ServiceUnavailableException('Facebook content is unavailable. Check the Page before retrying.');
    }
    if (error.code === '42501') throw new ForbiddenException('Messenger access was removed.');
    if (error.code === '23505') throw new HttpException('This Page already belongs to another workspace.', 409);
    if (error.code === '23514') {
      if (error.message === 'Message limit reached') throw new HttpException('Please wait before sending more replies.', 429);
      if (action === 'prepare_send') {
        throw new BadRequestException('Check the Page connection and the 24-hour reply window.');
      }
      throw new BadRequestException('The Messenger connection changed or expired. Connect again.');
    }
    throw new ServiceUnavailableException('Messenger could not save this operation. Please try again.');
  }
}
