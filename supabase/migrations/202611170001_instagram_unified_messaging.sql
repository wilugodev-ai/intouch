-- One-account Unified Login messaging pilot. The Instagram Login credential remains
-- independent and continues to authorize posts, comments, publishing and insights.
-- A binding is durable even after expiry/disconnection: recipient ID namespaces
-- must never silently fall back to Instagram Login after a conversation exists.
create table private.instagram_unified_credentials (
  connection_id uuid primary key,
  workspace_id uuid not null,
  account_id text not null unique check(account_id='17841409993619501'),
  parent_app_id text not null check(parent_app_id='3298543490345785'),
  config_id text not null check(config_id='1848538686298754'),
  system_user_id text not null check(system_user_id ~ '^[0-9]{5,40}$'),
  client_business_id text not null check(client_business_id ~ '^[0-9]{5,40}$'),
  authorization_id uuid not null,
  expires_at timestamptz not null,
  scopes text[] not null check(scopes @> array['instagram_basic','instagram_manage_messages']),
  encrypted_token text check(length(encrypted_token) between 30 and 20000),
  status text not null check(status in ('connected','reauthorize','disconnected')),
  bound_by uuid not null references auth.users,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key(workspace_id,connection_id) references public.channel_connections(workspace_id,id) on delete cascade,
  check(status<>'connected' or encrypted_token is not null)
);
create table private.instagram_unified_removed (
  connection_id uuid not null references private.instagram_unified_credentials on delete cascade,
  message_id text not null,
  primary key(connection_id,message_id)
);
create table private.instagram_unified_sends (
  message_id uuid primary key references public.messages on delete cascade,
  connection_id uuid not null references private.instagram_unified_credentials on delete cascade,
  authorization_id uuid not null
);
alter table private.instagram_unified_credentials enable row level security;
alter table private.instagram_unified_removed enable row level security;
alter table private.instagram_unified_sends enable row level security;
revoke all on private.instagram_unified_credentials,private.instagram_unified_removed,private.instagram_unified_sends from public,anon,authenticated,service_role;

create function public.instagram_unified_server(action text,payload jsonb default '{}'::jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare cc public.channel_connections; binding private.instagram_unified_credentials;
  c public.conversations; m public.messages; send private.instagram_unified_sends;
  event jsonb; party text; received timestamptz; customer uuid; result jsonb;
  effective_status text; message_key text; imported integer=0; current_binding boolean;
begin
  if coalesce(nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'role','')<>'service_role' then raise exception 'Server authorization required' using errcode='42501';end if;
  if payload is null or jsonb_typeof(payload)<>'object' then raise exception 'Invalid server request' using errcode='23514';end if;
  case action
  when 'health' then return '{"ready":true}'::jsonb;
  when 'bind' then
    perform 1 from public.workspace_members where workspace_id=(payload->>'workspace')::uuid and user_id=(payload->>'user')::uuid and role='owner' for share;
    if not found then raise exception 'Only workspace owners can bind Unified messaging' using errcode='42501';end if;
    if payload->>'account_id' is distinct from '17841409993619501'
      or payload->>'parent_app_id' is distinct from '3298543490345785'
      or payload->>'config_id' is distinct from '1848538686298754'
      or payload->>'token_type' is distinct from 'SYSTEM_USER'
      or payload->'asset_ids' is distinct from jsonb_build_array(payload->>'account_id')
      or coalesce(payload->>'system_user_id','') !~ '^[0-9]{5,40}$'
      or coalesce(payload->>'client_business_id','') !~ '^[0-9]{5,40}$'
      or coalesce(payload->>'authorization_id','') !~ '^[0-9a-fA-F-]{36}$'
      or coalesce(length(payload->>'encrypted_token'),0) not between 30 and 20000
      or jsonb_typeof(payload->'scopes') is distinct from 'array'
      or not coalesce(payload->'scopes' @> '["instagram_basic","instagram_manage_messages"]'::jsonb,false)
      or nullif(payload->>'expires_at','') is null
      or (payload->>'expires_at')::timestamptz<=now()
      or (payload->>'expires_at')::timestamptz>now()+interval '61 days'
    then raise exception 'Unified pilot authorization does not match the approved account and configuration' using errcode='23514';end if;
    -- The same account lock and row lock are used by child connection/ingestion.
    perform pg_advisory_xact_lock(hashtextextended(payload->>'account_id',1));
    select * into cc from public.channel_connections where id=(payload->>'connection')::uuid and workspace_id=(payload->>'workspace')::uuid and channel='Instagram' and external_account_id=payload->>'account_id' for update;
    if not found then raise exception 'Exact Instagram connection not found' using errcode='23514';end if;
    select * into binding from private.instagram_unified_credentials where connection_id=cc.id for update;
    current_binding=found;
    if current_binding then
      if binding.account_id<>payload->>'account_id' or binding.parent_app_id<>payload->>'parent_app_id' or binding.config_id<>payload->>'config_id'
        or binding.system_user_id<>payload->>'system_user_id' or binding.client_business_id<>payload->>'client_business_id'
      then raise exception 'The Unified messaging identity is immutable' using errcode='23514';end if;
      if binding.authorization_id=(payload->>'authorization_id')::uuid then raise exception 'Use a new authorization for renewed credentials' using errcode='23514';end if;
    elsif exists(select 1 from public.conversations where connection_id=cc.id) then
      raise exception 'The pilot requires an empty Instagram inbox before binding' using errcode='23514';
    end if;
    insert into private.instagram_unified_credentials(connection_id,workspace_id,account_id,parent_app_id,config_id,system_user_id,client_business_id,authorization_id,expires_at,scopes,encrypted_token,status,bound_by)
      values(cc.id,cc.workspace_id,cc.external_account_id,payload->>'parent_app_id',payload->>'config_id',payload->>'system_user_id',payload->>'client_business_id',(payload->>'authorization_id')::uuid,(payload->>'expires_at')::timestamptz,array(select jsonb_array_elements_text(payload->'scopes')),payload->>'encrypted_token','connected',(payload->>'user')::uuid)
      on conflict(connection_id) do update set authorization_id=excluded.authorization_id,expires_at=excluded.expires_at,scopes=excluded.scopes,encrypted_token=excluded.encrypted_token,status='connected',bound_by=excluded.bound_by,updated_at=now();
    update public.channel_connections set status='connected' where id=cc.id;
    return jsonb_build_object('route','unified','connection_id',cc.id,'account_id',cc.external_account_id,'parent_app_id',payload->>'parent_app_id','authorization_id',payload->>'authorization_id','status','connected');
  when 'credential' then
    select * into binding from private.instagram_unified_credentials where connection_id=(payload->>'connection')::uuid and workspace_id=(payload->>'workspace')::uuid;
    if not found then return null;end if;
    effective_status=case when binding.status='connected' and binding.expires_at<=now() then 'reauthorize' else binding.status end;
    return jsonb_build_object('route','unified','status',effective_status,'connection_id',binding.connection_id,'account_id',binding.account_id,'parent_app_id',binding.parent_app_id,'config_id',binding.config_id,'authorization_id',binding.authorization_id,'expires_at',binding.expires_at,'scopes',binding.scopes,
      'encrypted_token',case when effective_status='connected' then binding.encrypted_token else null end);
  when 'routes' then
    if not exists(select 1 from public.workspace_members where workspace_id=(payload->>'workspace')::uuid and user_id=(payload->>'user')::uuid) then raise exception 'Workspace membership required' using errcode='42501';end if;
    select coalesce(jsonb_agg(jsonb_build_object('route','unified','connection_id',b.connection_id,'account_id',b.account_id,'parent_app_id',b.parent_app_id,'authorization_id',b.authorization_id,'expires_at',b.expires_at,'status',case when b.status='connected' and b.expires_at<=now() then 'reauthorize' else b.status end)),'[]'::jsonb) into result
      from private.instagram_unified_credentials b where b.workspace_id=(payload->>'workspace')::uuid;
    return result;
  when 'routable' then
    if jsonb_typeof(payload->'account_ids') is distinct from 'array' or jsonb_array_length(payload->'account_ids')>1000 then raise exception 'Invalid account selection' using errcode='23514';end if;
    select coalesce(jsonb_agg(jsonb_build_object('account_id',b.account_id,'parent_app_id',b.parent_app_id,'connection_id',b.connection_id,'workspace',b.workspace_id)),'[]'::jsonb) into result
      from private.instagram_unified_credentials b where b.status='connected' and b.expires_at>now() and b.account_id in(select jsonb_array_elements_text(payload->'account_ids'));
    return result;
  when 'reauthorize' then
    perform 1 from public.channel_connections where id=(payload->>'connection')::uuid and workspace_id=(payload->>'workspace')::uuid and channel='Instagram' for update;
    update private.instagram_unified_credentials set encrypted_token=null,status='reauthorize',updated_at=now() where connection_id=(payload->>'connection')::uuid and workspace_id=(payload->>'workspace')::uuid and authorization_id=(payload->>'authorization_id')::uuid and status<>'disconnected';
    if not found then return '{"updated":false}'::jsonb;end if;
    -- Global connection remains usable by content when the child credential is valid.
    update public.channel_connections set status='reauthorize' where id=(payload->>'connection')::uuid and not exists(select 1 from private.instagram_credentials where connection_id=public.channel_connections.id and expires_at>now());
    return '{"updated":true}'::jsonb;
  when 'revoke' then
    if payload->>'parent_app_id' is distinct from '3298543490345785' or coalesce(payload->>'system_user_id','') !~ '^[0-9]{5,40}$' then raise exception 'Invalid Unified revocation identity' using errcode='23514';end if;
    perform 1 from public.channel_connections where id in(select connection_id from private.instagram_unified_credentials where parent_app_id=payload->>'parent_app_id' and system_user_id=payload->>'system_user_id') order by id for update;
    update private.instagram_unified_credentials set encrypted_token=null,status='reauthorize',updated_at=now() where parent_app_id=payload->>'parent_app_id' and system_user_id=payload->>'system_user_id' and status<>'disconnected';
    update public.channel_connections set status='reauthorize' where id in(select connection_id from private.instagram_unified_credentials where parent_app_id=payload->>'parent_app_id' and system_user_id=payload->>'system_user_id' and status='reauthorize') and not exists(select 1 from private.instagram_credentials where connection_id=public.channel_connections.id and expires_at>now());
    return '{"revoked":true}'::jsonb;
  when 'inbound' then
    if payload->>'parent_app_id' is distinct from '3298543490345785' or jsonb_typeof(payload->'events') is distinct from 'array' or jsonb_array_length(payload->'events')>1000 then raise exception 'Invalid Unified events' using errcode='23514';end if;
    -- One connection row lock serializes binding, ingestion, rotation and disconnect.
    perform 1 from public.channel_connections where channel='Instagram' and external_account_id in(select value->>'account_id' from jsonb_array_elements(payload->'events')) order by id for update;
    for event in select value from jsonb_array_elements(payload->'events') loop
      select * into binding from private.instagram_unified_credentials where account_id=event->>'account_id' and parent_app_id=payload->>'parent_app_id' and status='connected' and expires_at>now();
      if not found then continue;end if;
      if payload ? 'authorization_id' and (payload->>'authorization_id')::uuid is distinct from binding.authorization_id then raise exception 'Unified authorization changed during sync' using errcode='23514';end if;
      party=event->>'from';
      if coalesce(party,'') !~ '^[0-9]{5,40}$' or coalesce(length(event->>'id'),0) not between 1 and 1000 or coalesce(event->>'event','') not in ('message','delete') then raise exception 'Invalid Unified message identity' using errcode='23514';end if;
      message_key='instagram-unified:'||binding.parent_app_id||':'||binding.account_id||':'||(event->>'id');
      if event->>'event'='delete' then
        insert into private.instagram_unified_removed(connection_id,message_id) values(binding.connection_id,event->>'id') on conflict do nothing;
        update public.messages set body='[Message removed on Instagram]',kind='deleted' where workspace_id=binding.workspace_id and provider_message_id=message_key;
        continue;
      end if;
      if exists(select 1 from private.instagram_unified_removed where connection_id=binding.connection_id and message_id=event->>'id') or exists(select 1 from public.messages where workspace_id=binding.workspace_id and provider_message_id=message_key) then continue;end if;
      if event->>'timestamp' is null or event->>'body' is null or coalesce(event->>'kind','') not in ('text','unsupported') then raise exception 'Invalid Unified message content' using errcode='23514';end if;
      received=(event->>'timestamp')::timestamptz;
      if received>now()+interval '5 minutes' or received<'2000-01-01'::timestamptz then raise exception 'Invalid Unified message timestamp' using errcode='23514';end if;
      received=least(received,now());
      select * into c from public.conversations where connection_id=binding.connection_id and external_participant=party;
      if not found then
        insert into public.contacts(workspace_id,name) values(binding.workspace_id,'Instagram user '||party) returning id into customer;
        insert into public.conversations(workspace_id,contact_id,connection_id,external_participant,last_inbound_at) values(binding.workspace_id,customer,binding.connection_id,party,received) returning * into c;
      else update public.conversations set last_inbound_at=greatest(last_inbound_at,received),status='Open' where id=c.id;end if;
      insert into public.messages(workspace_id,conversation_id,provider_message_id,direction,body,kind,created_at,delivery_status)
        values(binding.workspace_id,c.id,message_key,'inbound',left(event->>'body',4096),event->>'kind',received,'received') on conflict(workspace_id,provider_message_id) do nothing;
      if found then imported=imported+1;end if;
    end loop;
    return jsonb_build_object('processed',true,'imported',imported);
  when 'finish_send' then
    select * into m from public.messages where workspace_id=(payload->>'workspace')::uuid and request_key=(payload->>'request')::uuid for update;
    if not found then raise exception 'Message not found' using errcode='23514';end if;
    select * into send from private.instagram_unified_sends where message_id=m.id;
    if not found then raise exception 'Message belongs to another messaging route' using errcode='23514';end if;
    select * into binding from private.instagram_unified_credentials where connection_id=send.connection_id;
    if payload->>'parent_app_id' is distinct from binding.parent_app_id or (payload->>'authorization_id')::uuid is distinct from send.authorization_id then raise exception 'Message authorization does not match' using errcode='23514';end if;
    if payload->>'status' is null or payload->>'status' not in ('accepted','unknown','failed') or (payload->>'status'='accepted' and coalesce(length(payload->>'provider_id'),0) not between 1 and 1000) then raise exception 'Invalid send result' using errcode='23514';end if;
    if m.delivery_status<>'sending' then return to_jsonb(m);end if;
    update public.messages set provider_message_id=case when payload->>'provider_id' is null then provider_message_id else 'instagram-unified:'||binding.parent_app_id||':'||binding.account_id||':'||(payload->>'provider_id') end,delivery_status=payload->>'status',error_code=left(payload->>'error_code',100) where id=m.id returning * into m;
    return to_jsonb(m);
  else raise exception 'Unknown Unified server operation' using errcode='23514';
  end case;
end $$;
revoke all on function public.instagram_unified_server(text,jsonb) from public,anon,authenticated;
grant execute on function public.instagram_unified_server(text,jsonb) to service_role;

create function public.instagram_unified_prepare_send(target uuid,thread uuid,request_id uuid,content text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare c public.conversations; binding private.instagram_unified_credentials; m public.messages;
begin
  if not private.can_write(target) then raise exception 'Your role cannot send messages' using errcode='42501';end if;
  if content is null or length(trim(content)) not between 1 and 1000 or request_id is null then raise exception 'Invalid message' using errcode='23514';end if;
  select * into c from public.conversations where workspace_id=target and id=thread;
  if not found then raise exception 'Conversation not found' using errcode='23514';end if;
  -- Lock connection before the idempotency key, matching the legacy wrapper.
  perform 1 from public.channel_connections where id=c.connection_id and workspace_id=target and channel='Instagram' for update;
  perform pg_advisory_xact_lock(hashtextextended(target::text||request_id::text,0));
  select * into m from public.messages where workspace_id=target and request_key=request_id;
  if found then
    if m.conversation_id<>thread or m.body<>trim(content) or m.actor_id is distinct from auth.uid() or not exists(select 1 from private.instagram_unified_sends where message_id=m.id) then raise exception 'Message request does not match' using errcode='23514';end if;
    return jsonb_build_object('created',false,'message',to_jsonb(m),'route','unified');
  end if;
  select * into binding from private.instagram_unified_credentials where connection_id=c.connection_id and workspace_id=target;
  if not found or binding.status<>'connected' or binding.expires_at<=now() or binding.encrypted_token is null then raise exception 'Reconnect Unified Instagram messaging before sending' using errcode='23514';end if;
  if (select count(*) from public.messages msg join public.conversations conv on conv.id=msg.conversation_id where conv.connection_id=binding.connection_id and msg.direction='outbound' and msg.created_at>now()-interval '1 minute')>=30 or (select count(*) from public.messages msg join public.conversations conv on conv.id=msg.conversation_id where conv.connection_id=binding.connection_id and msg.direction='outbound' and msg.created_at>now()-interval '1 day')>=500 then raise exception 'Message limit reached' using errcode='23514';end if;
  if c.external_participant is null or c.last_inbound_at is null or c.last_inbound_at<=now()-interval '24 hours' then raise exception 'The customer must message you again before you can send a text reply' using errcode='23514';end if;
  insert into public.messages(workspace_id,conversation_id,provider_message_id,direction,body,request_key,actor_id,delivery_status)
    values(target,thread,'pending:'||request_id::text,'outbound',trim(content),request_id,auth.uid(),'sending') returning * into m;
  insert into private.instagram_unified_sends(message_id,connection_id,authorization_id) values(m.id,binding.connection_id,binding.authorization_id);
  return jsonb_build_object('created',true,'message',to_jsonb(m),'route','unified','account_id',binding.account_id,'recipient',c.external_participant,'connection_id',binding.connection_id,'parent_app_id',binding.parent_app_id,'authorization_id',binding.authorization_id);
end $$;
revoke all on function public.instagram_unified_prepare_send(uuid,uuid,uuid,text) from public,anon;
grant execute on function public.instagram_unified_prepare_send(uuid,uuid,uuid,text) to authenticated;

-- Keep legacy behavior intact for unbound accounts, but close every fallback path.
-- Helpers are private and not executable by API roles directly.
alter function public.instagram_prepare_send(uuid,uuid,uuid,text) set schema private;
alter function private.instagram_prepare_send(uuid,uuid,uuid,text) rename to instagram_legacy_prepare_send;
revoke all on function private.instagram_legacy_prepare_send(uuid,uuid,uuid,text) from public,anon,authenticated,service_role;
create function public.instagram_prepare_send(target uuid,thread uuid,request_id uuid,content text) returns jsonb
language plpgsql security definer set search_path='' as $$
begin
  if not private.can_write(target) then raise exception 'Your role cannot send messages' using errcode='42501';end if;
  perform 1 from public.channel_connections where workspace_id=target and id in(select connection_id from public.conversations where workspace_id=target and id=thread) for update;
  if exists(select 1 from public.conversations c join private.instagram_unified_credentials b on b.connection_id=c.connection_id where c.workspace_id=target and c.id=thread) then raise exception 'Use the bound Unified messaging route' using errcode='23514';end if;
  return private.instagram_legacy_prepare_send(target,thread,request_id,content);
end $$;
revoke all on function public.instagram_prepare_send(uuid,uuid,uuid,text) from public,anon;
grant execute on function public.instagram_prepare_send(uuid,uuid,uuid,text) to authenticated;

alter function public.instagram_server(text,jsonb) set schema private;
alter function private.instagram_server(text,jsonb) rename to instagram_legacy_server;
revoke all on function private.instagram_legacy_server(text,jsonb) from public,anon,authenticated,service_role;
create function public.instagram_server(action text,payload jsonb default '{}'::jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare result jsonb; affected uuid[]; cc public.channel_connections;
begin
  if coalesce(nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'role','')<>'service_role' then raise exception 'Server authorization required' using errcode='42501';end if;
  if payload is null or jsonb_typeof(payload)<>'object' then raise exception 'Invalid server request' using errcode='23514';end if;
  if action='credential' and exists(select 1 from private.instagram_unified_credentials where connection_id=(payload->>'connection')::uuid and workspace_id=(payload->>'workspace')::uuid) then return null;end if;
  if action='finish_send' and exists(select 1 from public.messages m join public.conversations c on c.id=m.conversation_id join private.instagram_unified_credentials b on b.connection_id=c.connection_id where m.workspace_id=(payload->>'workspace')::uuid and m.request_key=(payload->>'request')::uuid) then raise exception 'Use the bound Unified messaging route' using errcode='23514';end if;
  if action='inbound' then
    if jsonb_typeof(payload->'events') is distinct from 'array' or jsonb_array_length(payload->'events')>1000 then raise exception 'Invalid events' using errcode='23514';end if;
    perform 1 from public.channel_connections where channel='Instagram' and external_account_id in(select value->>'account_id' from jsonb_array_elements(payload->'events')) order by id for update;
    select coalesce(jsonb_agg(e.value order by e.ordinality),'[]'::jsonb) into result from jsonb_array_elements(payload->'events') with ordinality as e(value,ordinality) where not exists(select 1 from private.instagram_unified_credentials where account_id=e.value->>'account_id');
    return private.instagram_legacy_server(action,jsonb_set(payload,'{events}',result));
  end if;
  if action='connect' then
    perform pg_advisory_xact_lock(hashtextextended(payload->>'account_id',1));
    perform 1 from public.channel_connections where channel='Instagram' and external_account_id=payload->>'account_id' for update;
  elsif action in ('activate','reauthorize') then
    perform 1 from public.channel_connections where id=(payload->>'connection')::uuid and workspace_id=(payload->>'workspace')::uuid and channel='Instagram' for update;
  elsif action in ('revoke','delete_request') then
    if action='delete_request' then
      select array_agg(connection_id) into affected from private.instagram_account_links where provider_user_id=payload->>'user_id';
    else select array_agg(connection_id) into affected from private.instagram_credentials where provider_user_id=payload->>'user_id';end if;
    perform 1 from public.channel_connections where id=any(affected) order by id for update;
  end if;
  if action='activate' and exists(select 1 from private.instagram_unified_credentials where connection_id=(payload->>'connection')::uuid and workspace_id=(payload->>'workspace')::uuid and status='connected' and expires_at>now()) then
    if not exists(select 1 from public.workspace_members where workspace_id=(payload->>'workspace')::uuid and user_id=(payload->>'user')::uuid and role='owner') then raise exception 'Owner access was removed' using errcode='42501';end if;
    update public.channel_connections set status='connected' where id=(payload->>'connection')::uuid and workspace_id=(payload->>'workspace')::uuid and channel='Instagram' and exists(select 1 from private.instagram_credentials where connection_id=public.channel_connections.id and authorization_id=(payload->>'authorization_id')::uuid) returning * into cc;
    if not found then raise exception 'Connection is not ready' using errcode='23514';end if;return to_jsonb(cc);
  end if;
  result=private.instagram_legacy_server(action,payload);
  -- Child connect must retain 'connecting' until grant_scopes/subscribe/activate.
  -- Unified messaging reads its own binding status throughout that handshake.
  if action in ('reauthorize','revoke') then
    update public.channel_connections set status='connected' where id in(select connection_id from private.instagram_unified_credentials where status='connected' and expires_at>now()) and (id=any(affected) or id=(payload->>'connection')::uuid or (channel='Instagram' and external_account_id=payload->>'account_id'));
  elsif action='delete_request' then
    -- A data-deletion request disables both integrations for the associated account.
    update private.instagram_unified_credentials set encrypted_token=null,status='disconnected',updated_at=now() where connection_id=any(affected);
    update public.channel_connections set status='disconnected' where id=any(affected) and channel='Instagram';
  end if;
  return result;
end $$;
revoke all on function public.instagram_server(text,jsonb) from public,anon,authenticated;
grant execute on function public.instagram_server(text,jsonb) to service_role;

create or replace function public.instagram_disconnect(target uuid,connection uuid) returns boolean language plpgsql security definer set search_path='' as $$
begin
  if not private.is_owner(target) then raise exception 'Only workspace owners can disconnect Instagram' using errcode='42501';end if;
  update public.channel_connections set status='disconnected' where workspace_id=target and id=connection and channel='Instagram';
  if not found then raise exception 'Connection not found' using errcode='23514';end if;
  delete from private.instagram_credentials where connection_id=connection;
  update private.instagram_unified_credentials set encrypted_token=null,status='disconnected',updated_at=now() where connection_id=connection and workspace_id=target;
  return true;
end $$;
