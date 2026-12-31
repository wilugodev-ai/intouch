-- Facebook Pages use the existing workspace-scoped connections, contacts and
-- inbox tables. Only the server can exchange a signup or persist a Page grant.
-- Match the API's base64url IV, authentication tag and encrypted token. The
-- accepted 20..20000 byte input expands to 27..26667 ciphertext characters.
create domain private.facebook_ciphertext as text check (
  length(value) between 67 and 26707 and
  value ~ '^[A-Za-z0-9_-]{16}[.][A-Za-z0-9_-]{22}[.][A-Za-z0-9_-]+$'
);
revoke all on domain private.facebook_ciphertext from public, anon, authenticated, service_role;

create table private.facebook_signup (
  state_hash text primary key check (state_hash ~ '^[0-9a-f]{64}$'),
  workspace_id uuid not null references public.workspaces on delete cascade,
  user_id uuid not null references auth.users on delete cascade,
  created_at timestamptz not null default now(),
  consumed_at timestamptz,
  selection_id uuid unique,
  provider_user_id text check (provider_user_id ~ '^[0-9]{1,40}$'),
  encrypted_token private.facebook_ciphertext,
  expires_at timestamptz,
  pages jsonb,
  unique(workspace_id,user_id)
);
create index facebook_signup_time on private.facebook_signup(created_at);
create index facebook_signup_provider on private.facebook_signup(provider_user_id);

create table private.facebook_credentials (
  connection_id uuid primary key references public.channel_connections on delete cascade,
  authorization_id uuid not null unique,
  provider_user_id text not null check (provider_user_id ~ '^[0-9]{1,40}$'),
  encrypted_token private.facebook_ciphertext not null,
  expires_at timestamptz,
  updated_at timestamptz not null default now()
);
create index facebook_credentials_provider on private.facebook_credentials(provider_user_id);

-- Fence OAuth exchanges already in flight when deauthorization arrives.
-- Only the hash is needed, and only for the lifetime of an unfinished signup.
create table private.facebook_revocations (
  person_hash bytea primary key,
  revoked_at timestamptz not null
);
alter table private.facebook_signup enable row level security;
alter table private.facebook_credentials enable row level security;
alter table private.facebook_revocations enable row level security;
revoke all on private.facebook_signup, private.facebook_credentials, private.facebook_revocations
  from public, anon, authenticated, service_role;

create function private.facebook_connection(action text, payload jsonb) returns jsonb
language plpgsql set search_path='' as $$
declare
  target uuid := (payload->>'workspace')::uuid;
  actor uuid := (payload->>'user')::uuid;
  pending private.facebook_signup;
  channel_row public.channel_connections;
  selected_page jsonb;
  expiry timestamptz;
  person text;
begin
  perform 1 from public.workspace_members
    where workspace_id=target and user_id=actor and role='owner' for share;
  if not found then
    raise exception 'Only workspace owners can manage Messenger' using errcode='42501';
  end if;
  -- A disconnect must invalidate every earlier signup in this workspace,
  -- including a consumed nonce whose exchange has not yet returned from Meta.
  perform pg_advisory_xact_lock(hashtextextended('facebook:workspace:'||target::text,0));
  if action='begin' then
    if coalesce(payload->>'state_hash','') !~ '^[0-9a-f]{64}$' then
      raise exception 'Invalid connection state' using errcode='23514';
    end if;
    delete from private.facebook_signup where state_hash in (
      select state_hash from private.facebook_signup
        where created_at<=now()-interval '10 minutes' or expires_at<=now()
        order by created_at limit 1000 for update skip locked
    );
    delete from private.facebook_revocations where revoked_at<=now()-interval '10 minutes';
    delete from private.facebook_signup where workspace_id=target and user_id=actor;
    insert into private.facebook_signup(state_hash,workspace_id,user_id)
      values(payload->>'state_hash',target,actor);
    return 'true'::jsonb;
  elsif action='consume' then
    update private.facebook_signup set consumed_at=now()
      where workspace_id=target and user_id=actor and state_hash=payload->>'state_hash'
        and consumed_at is null and created_at>now()-interval '10 minutes';
    if not found then
      raise exception 'Connection attempt expired or was already used' using errcode='23514';
    end if;
    return 'true'::jsonb;
  elsif action='disconnect' then
    delete from private.facebook_signup where workspace_id=target;
    update public.channel_connections set status='disconnected'
      where workspace_id=target and channel='Facebook' and id=(payload->>'connection')::uuid
      returning * into channel_row;
    if not found then raise exception 'Connection not found' using errcode='23514'; end if;
    delete from private.facebook_credentials where connection_id=channel_row.id;
    return 'true'::jsonb;
  elsif action='activate' then
    select * into channel_row from public.channel_connections
      where workspace_id=target and channel='Facebook' and id=(payload->>'connection')::uuid
        and connected_by=actor and status in ('connecting','connected') for update;
    if not found or not exists (
      select 1 from private.facebook_credentials where connection_id=channel_row.id
        and authorization_id=(payload->>'authorization_id')::uuid
        and (expires_at is null or expires_at>now())
    ) then raise exception 'Connection authorization changed' using errcode='23514'; end if;
    update public.channel_connections set status='connected' where id=channel_row.id
      returning * into channel_row;
    return to_jsonb(channel_row);
  end if;

  if action in ('prepare','bind') then
    expiry := (payload->>'expires_at')::timestamptz;
    if payload->>'encrypted_token' is null
       or (expiry is not null and (not isfinite(expiry) or expiry<=now())) then
      raise exception 'Invalid encrypted authorization' using errcode='23514';
    end if;
  end if;
  if action='prepare' then
    person := payload->>'provider_user_id';
    if coalesce(person,'') !~ '^[0-9]{1,40}$' or payload->>'selection_id' is null
       or jsonb_typeof(payload->'pages') is distinct from 'array'
       or jsonb_array_length(payload->'pages') not between 1 and 100
       or exists (
         select 1 from jsonb_array_elements(payload->'pages') p
           where jsonb_typeof(p->'id') is distinct from 'string'
             or jsonb_typeof(p->'name') is distinct from 'string'
             or coalesce(p->>'id','') !~ '^[0-9]{5,40}$'
             or coalesce(length(trim(p->>'name')),0) not between 1 and 300
       ) or (select count(distinct p->>'id') from jsonb_array_elements(payload->'pages') p)
             <>jsonb_array_length(payload->'pages') then
      raise exception 'Invalid Facebook Page grant' using errcode='23514';
    end if;
    perform pg_advisory_xact_lock(hashtextextended('facebook:person:'||person,0));
    -- Whitelist the two display fields even if Meta returned other Page data.
    update private.facebook_signup s set selection_id=(payload->>'selection_id')::uuid,
      provider_user_id=person, encrypted_token=payload->>'encrypted_token', expires_at=expiry,
      pages=(select jsonb_agg(jsonb_build_object('id',p->>'id','name',trim(p->>'name')))
               from jsonb_array_elements(payload->'pages') p)
      where s.workspace_id=target and s.user_id=actor and s.state_hash=payload->>'state_hash'
        and s.consumed_at is not null and s.selection_id is null
        and s.created_at>now()-interval '10 minutes'
        and not exists (
          select 1 from private.facebook_revocations
            where person_hash=sha256(convert_to(person,'UTF8')) and revoked_at>=s.created_at
        )
      returning * into pending;
    if not found then
      raise exception 'Connection attempt expired or was already used' using errcode='23514';
    end if;
    return jsonb_build_object('prepared',true,'selection_id',pending.selection_id,
      'selection_expires_at',least(pending.created_at+interval '10 minutes',pending.expires_at));
  end if;

  select * into pending from private.facebook_signup
    where workspace_id=target and user_id=actor and selection_id=(payload->>'selection')::uuid for update;
  if not found then return null; end if;
  if pending.created_at<=now()-interval '10 minutes' or pending.expires_at<=now() then
    delete from private.facebook_signup where state_hash=pending.state_hash;
    return null;
  end if;
  if action='selection' then
    return jsonb_build_object('selection_id',pending.selection_id,'provider_user_id',pending.provider_user_id,
      'encrypted_token',pending.encrypted_token,'pages',pending.pages,'expires_at',pending.expires_at);
  end if;

  select value into selected_page from jsonb_array_elements(pending.pages)
    where value->>'id'=payload->>'page_id';
  if not found or payload->>'authorization_id' is null then
    raise exception 'Page was not included in this selection' using errcode='23514';
  end if;
  -- The unique (channel, external_account_id) also reserves disconnected
  -- Pages. Reauthorizing can restore access only to the original workspace.
  insert into public.channel_connections as existing
    (workspace_id,channel,external_account_id,display_name,status,connected_by)
    values(target,'Facebook',selected_page->>'id',selected_page->>'name','connecting',actor)
    on conflict(channel,external_account_id) do update
      set display_name=excluded.display_name, status='connecting', connected_by=actor
      where existing.workspace_id=target
    returning * into channel_row;
  if not found then
    raise exception 'Page belongs to another workspace' using errcode='23505';
  end if;
  insert into private.facebook_credentials as existing
    (connection_id,authorization_id,provider_user_id,encrypted_token,expires_at)
    values(channel_row.id,(payload->>'authorization_id')::uuid,pending.provider_user_id,
           payload->>'encrypted_token',expiry)
    on conflict(connection_id) do update
      set authorization_id=excluded.authorization_id, provider_user_id=excluded.provider_user_id,
          encrypted_token=excluded.encrypted_token, expires_at=excluded.expires_at, updated_at=now()
      where existing.authorization_id<>excluded.authorization_id;
  if not found then raise exception 'Authorization already used' using errcode='23514'; end if;
  delete from private.facebook_signup where state_hash=pending.state_hash;
  return to_jsonb(channel_row);
end $$;

create function private.facebook_inbound(events jsonb) returns jsonb
language plpgsql set search_path='' as $$
declare
  page public.channel_connections;
  event jsonb;
  participant text;
  message_key text;
  received timestamptz;
  customer_id uuid;
  thread_id uuid;
  imported integer := 0;
begin
  if jsonb_typeof(events) is distinct from 'array' or jsonb_array_length(events)>1000 then
    raise exception 'Invalid Messenger events' using errcode='23514';
  end if;
  -- Lock Pages in a stable order. Concurrent webhook retries, credential
  -- rotation, disconnects and send claims serialize on the same Page row.
  for page in
    select * from public.channel_connections where channel='Facebook'
      and external_account_id in (select value->>'page_id' from jsonb_array_elements(events))
      and status in ('connected','connecting') order by id for update
  loop
    if not exists (
      select 1 from private.facebook_credentials where connection_id=page.id
        and (expires_at is null or expires_at>now())
        and (page.status='connected' or updated_at>now()-interval '10 minutes')
    ) then continue; end if;
    for event in select value from jsonb_array_elements(events) where value->>'page_id'=page.external_account_id
    loop
      participant := event->>'from';
      if coalesce(participant,'') !~ '^[0-9]{5,40}$' or participant=page.external_account_id
         or event->>'event' is distinct from 'message'
         or coalesce(length(event->>'id'),0) not between 1 and 1000
         or coalesce(event->>'kind','') not in ('text','unsupported')
         or event->>'body' is null or event->>'timestamp' is null then
        raise exception 'Invalid Messenger message' using errcode='23514';
      end if;
      message_key := 'facebook:'||page.external_account_id||':'||(event->>'id');
      if exists (select 1 from public.messages where workspace_id=page.workspace_id
                   and provider_message_id=message_key) then continue; end if;
      received := (event->>'timestamp')::timestamptz;
      if received>now()+interval '5 minutes' or received<'2000-01-01'::timestamptz then
        raise exception 'Invalid message timestamp' using errcode='23514';
      end if;
      received := least(received,now());
      -- A PSID is local to a single Page. A similarly named CRM contact or
      -- an identical numeric identifier on another Page is a different peer.
      update public.conversations set last_inbound_at=greatest(last_inbound_at,received), status='Open'
        where connection_id=page.id and external_participant=participant returning id into thread_id;
      if not found then
        insert into public.contacts(workspace_id,name) values(page.workspace_id,'Facebook user '||participant)
          returning id into customer_id;
        insert into public.conversations(workspace_id,contact_id,connection_id,external_participant,last_inbound_at)
          values(page.workspace_id,customer_id,page.id,participant,received) returning id into thread_id;
      end if;
      insert into public.messages(workspace_id,conversation_id,provider_message_id,direction,body,kind,created_at)
        values(page.workspace_id,thread_id,message_key,'inbound',left(event->>'body',4096),event->>'kind',received);
      imported := imported+1;
    end loop;
  end loop;
  return jsonb_build_object('imported',imported);
end $$;

create function private.facebook_prepare_send(payload jsonb) returns jsonb
language plpgsql set search_path='' as $$
declare
  target uuid := (payload->>'workspace')::uuid;
  actor uuid := (payload->>'user')::uuid;
  request_id uuid := (payload->>'request_id')::uuid;
  content text := trim(payload->>'body');
  page public.channel_connections;
  thread public.conversations;
  message public.messages;
  authorization_id uuid;
  minute_count bigint;
  day_count bigint;
begin
  perform 1 from public.workspace_members where workspace_id=target and user_id=actor
    and role in ('owner','member') for share;
  if not found then raise exception 'Workspace write access required' using errcode='42501'; end if;
  if request_id is null or coalesce(length(content),0) not between 1 and 2000 then
    raise exception 'Invalid Messenger reply' using errcode='23514';
  end if;
  select cc.* into page from public.channel_connections cc join public.conversations c on c.connection_id=cc.id
    where cc.workspace_id=target and cc.channel='Facebook' and c.id=(payload->>'thread')::uuid for update of cc;
  if not found then raise exception 'Conversation not found' using errcode='23514'; end if;
  select * into thread from public.conversations where connection_id=page.id and id=(payload->>'thread')::uuid;
  perform pg_advisory_xact_lock(hashtextextended(target::text||request_id::text,0));
  select * into message from public.messages where workspace_id=target and request_key=request_id;
  if found then
    if message.conversation_id<>thread.id or message.actor_id is distinct from actor or message.body<>content then
      raise exception 'Message request does not match' using errcode='23514';
    end if;
    return jsonb_build_object('created',false,'message',to_jsonb(message));
  end if;
  select cred.authorization_id into authorization_id from private.facebook_credentials cred
    where connection_id=page.id and (expires_at is null or expires_at>now());
  if not found or page.status<>'connected' then
    raise exception 'Reconnect Messenger before sending' using errcode='23514';
  end if;
  if thread.external_participant is null or thread.last_inbound_at is null
     or thread.last_inbound_at<=clock_timestamp()-interval '24 hours' then
    raise exception 'The customer must message this Page again to reopen the 24-hour window' using errcode='23514';
  end if;
  select count(*) filter(where m.created_at>now()-interval '1 minute'),count(*) into minute_count,day_count
    from public.messages m join public.conversations c on c.id=m.conversation_id
    where c.connection_id=page.id and m.direction='outbound' and m.created_at>now()-interval '1 day';
  if minute_count>=30 or day_count>=500 then raise exception 'Message limit reached' using errcode='23514'; end if;
  insert into public.messages(workspace_id,conversation_id,provider_message_id,direction,body,request_key,actor_id,delivery_status)
    values(target,thread.id,'facebook:pending:'||request_id::text,'outbound',content,request_id,actor,'sending')
    returning * into message;
  return jsonb_build_object('created',true,'message',to_jsonb(message),'connection_id',page.id,
    'recipient',thread.external_participant,'authorization_id',authorization_id,'page_id',page.external_account_id);
end $$;

revoke all on function private.facebook_connection(text,jsonb),private.facebook_inbound(jsonb),
  private.facebook_prepare_send(jsonb) from public, anon, authenticated, service_role;

create function public.facebook_server(action text, payload jsonb default '{}'::jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  target uuid;
  page public.channel_connections;
  message public.messages;
  person text;
  result jsonb;
begin
  if (nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'role') is distinct from 'service_role' then
    raise exception 'Server authorization required' using errcode='42501';
  end if;
  if jsonb_typeof(payload) is distinct from 'object' then
    raise exception 'Invalid server request' using errcode='23514';
  end if;
  case action
  when 'health' then return '{"ready":true}'::jsonb;
  when 'begin','consume','prepare','selection','bind','activate','disconnect' then
    return private.facebook_connection(action,payload);
  when 'active' then
    target := (payload->>'workspace')::uuid;
    perform 1 from public.workspace_members
      where workspace_id=target and user_id=(payload->>'user')::uuid for share;
    if not found then raise exception 'Workspace membership required' using errcode='42501'; end if;
    select coalesce(jsonb_agg(cc.id order by cc.id),'[]'::jsonb) into result
      from public.channel_connections cc join private.facebook_credentials cred on cred.connection_id=cc.id
      where cc.workspace_id=target and cc.channel='Facebook' and cc.status='connected'
        and (cred.expires_at is null or cred.expires_at>now());
    return result;
  when 'inbound' then return private.facebook_inbound(payload->'events');
  when 'prepare_send' then return private.facebook_prepare_send(payload);
  when 'credential' then
    select jsonb_build_object('connection_id',cc.id,'page_id',cc.external_account_id,
      'authorization_id',cred.authorization_id,'provider_user_id',cred.provider_user_id,
      'encrypted_token',cred.encrypted_token,'expires_at',cred.expires_at) into result
      from public.channel_connections cc join private.facebook_credentials cred on cred.connection_id=cc.id
      where cc.workspace_id=(payload->>'workspace')::uuid and cc.id=(payload->>'connection')::uuid
        and cc.channel='Facebook' and cc.status='connected' and (cred.expires_at is null or cred.expires_at>now());
    return result;
  when 'reauthorize' then
    select * into page from public.channel_connections where channel='Facebook'
      and workspace_id=(payload->>'workspace')::uuid and id=(payload->>'connection')::uuid for update;
    delete from private.facebook_credentials where connection_id=page.id
      and authorization_id=(payload->>'authorization_id')::uuid;
    if not found then return '{"updated":false}'::jsonb; end if;
    update public.channel_connections set status='reauthorize' where id=page.id;
    return '{"updated":true}'::jsonb;
  when 'deauthorize' then
    person := payload->>'user_id';
    if coalesce(person,'') !~ '^[0-9]{1,40}$' then
      raise exception 'Invalid Messenger authorization' using errcode='23514';
    end if;
    perform pg_advisory_xact_lock(hashtextextended('facebook:person:'||person,0));
    insert into private.facebook_revocations(person_hash,revoked_at)
      values(sha256(convert_to(person,'UTF8')),clock_timestamp())
      on conflict(person_hash) do update set revoked_at=excluded.revoked_at;
    delete from private.facebook_signup where provider_user_id=person;
    perform 1 from public.channel_connections where channel='Facebook' and id in (
      select connection_id from private.facebook_credentials where provider_user_id=person
    ) order by id for update;
    with revoked as (
      delete from private.facebook_credentials where provider_user_id=person returning connection_id
    )
    update public.channel_connections set status='reauthorize' where id in (select connection_id from revoked);
    return '{"revoked":true}'::jsonb;
  when 'sent' then
    target := (payload->>'workspace')::uuid;
    select m.* into message from public.messages m join public.conversations c on c.id=m.conversation_id
      join public.channel_connections cc on cc.id=c.connection_id
      where m.workspace_id=target and m.id=(payload->>'message')::uuid
        and cc.channel='Facebook' and m.direction='outbound' and m.request_key is not null for update of m;
    if not found then raise exception 'Messenger reply not found' using errcode='23514'; end if;
    if message.delivery_status<>'sending' then return to_jsonb(message); end if;
    if coalesce(payload->>'status','') not in ('accepted','unknown','failed')
       or (payload->>'status'='accepted' and coalesce(length(payload->>'provider_id'),0) not between 1 and 1000) then
      raise exception 'Invalid send result' using errcode='23514';
    end if;
    select cc.* into page from public.channel_connections cc join public.conversations c on c.connection_id=cc.id
      where c.id=message.conversation_id;
    update public.messages set
      provider_message_id=case when payload->>'status'='accepted'
        then 'facebook:'||page.external_account_id||':'||(payload->>'provider_id') else provider_message_id end,
      delivery_status=payload->>'status',
      error_code=case when payload->>'error_code' ~ '^[A-Za-z0-9_-]{1,100}$' then payload->>'error_code' end
      where id=message.id returning * into message;
    return to_jsonb(message);
  else raise exception 'Unknown Messenger operation' using errcode='23514';
  end case;
end $$;
revoke all on function public.facebook_server(text,jsonb) from public, anon, authenticated;
grant execute on function public.facebook_server(text,jsonb) to service_role;
