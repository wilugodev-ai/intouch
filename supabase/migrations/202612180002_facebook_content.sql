-- Content is an optional, separately authorized feature of an existing Page.
-- The one-way references let Messenger work without a content grant.
create table private.facebook_content_signup (
  connection_id uuid primary key references private.facebook_credentials(connection_id) on delete cascade,
  workspace_id uuid not null,
  user_id uuid not null,
  messenger_authorization_id uuid not null,
  state_hash text not null unique check (state_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  consumed_at timestamptz,
  foreign key(workspace_id,connection_id) references public.channel_connections(workspace_id,id) on delete cascade,
  foreign key(workspace_id,user_id) references public.workspace_members(workspace_id,user_id) on delete cascade
);

create table private.facebook_content_credentials (
  connection_id uuid primary key references private.facebook_credentials(connection_id) on delete cascade,
  workspace_id uuid not null,
  user_id uuid not null,
  messenger_authorization_id uuid not null,
  authorization_id uuid not null unique default gen_random_uuid(),
  person_hash bytea not null,
  encrypted_token private.facebook_ciphertext not null,
  expires_at timestamptz,
  foreign key(workspace_id,connection_id) references public.channel_connections(workspace_id,id) on delete cascade,
  foreign key(workspace_id,user_id) references public.workspace_members(workspace_id,user_id) on delete cascade
);
create index facebook_content_person on private.facebook_content_credentials(person_hash);

-- The request identity survives disconnection so an uncertain write cannot be
-- submitted again by reauthorizing. No photo, URL, caption or comment is stored.
create table private.facebook_content_operations (
  id uuid primary key,
  workspace_id uuid not null,
  connection_id uuid not null,
  authorization_id uuid not null,
  actor_id uuid references auth.users on delete set null,
  kind text not null check (kind in ('photo','reply')),
  fingerprint text not null check (fingerprint ~ '^[0-9a-f]{64}$'),
  status text not null default 'sending' check (status in ('sending','completed','failed','unknown')),
  provider_id text check (provider_id ~ '^[0-9][0-9_]{0,199}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key(workspace_id,connection_id) references public.channel_connections(workspace_id,id) on delete cascade
);
create index facebook_content_operations_recent on private.facebook_content_operations(connection_id,created_at desc);
alter table private.facebook_content_signup enable row level security;
alter table private.facebook_content_credentials enable row level security;
alter table private.facebook_content_operations enable row level security;
revoke all on private.facebook_content_signup, private.facebook_content_credentials, private.facebook_content_operations
  from public, anon, authenticated, service_role;

-- Messenger deletes its credential on disconnect, revoke or token failure
-- (ON DELETE CASCADE above). Reconnecting replaces it in place instead.
create function private.facebook_content_reset() returns trigger
language plpgsql set search_path='' as $$
begin
  delete from private.facebook_content_signup where connection_id=old.connection_id
    and messenger_authorization_id=old.authorization_id;
  delete from private.facebook_content_credentials where connection_id=old.connection_id
    and messenger_authorization_id=old.authorization_id;
  return null;
end $$;
create trigger facebook_content_reset after update of authorization_id on private.facebook_credentials
  for each row when (old.authorization_id is distinct from new.authorization_id)
  execute function private.facebook_content_reset();

-- The person who granted content rights may differ from the Messenger owner.
-- The shared parent-app callback already records both deletion and revocation.
create function private.facebook_content_revoke() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  delete from private.facebook_content_credentials where person_hash=new.person_hash;
  return null;
end $$;
-- Run under the trigger owner's restricted grant after the Messenger RPC
-- has taken its Page locks and completed its own credential cascades.
create constraint trigger facebook_content_revoke after insert or update on private.facebook_revocations
  deferrable initially deferred for each row execute function private.facebook_content_revoke();
revoke all on function private.facebook_content_reset(),private.facebook_content_revoke()
  from public, anon, authenticated, service_role;

create function private.facebook_content_result(op private.facebook_content_operations) returns jsonb
language sql stable set search_path='' as $$
  select jsonb_build_object('id',op.id,'status',op.status,'kind',op.kind,
                            'updated_at',op.updated_at,'provider_id',op.provider_id)
$$;
revoke all on function private.facebook_content_result(private.facebook_content_operations)
  from public, anon, authenticated, service_role;

create function public.facebook_content_server(action text,payload jsonb default '{}'::jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  target uuid;
  actor uuid;
  member_role text;
  page public.channel_connections;
  messenger private.facebook_credentials;
  grant_row private.facebook_content_credentials;
  op private.facebook_content_operations;
  person text;
  expiry timestamptz;
  request_id uuid;
  recent_count bigint;
  daily_count bigint;
  result jsonb;
begin
  if (nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'role') is distinct from 'service_role' then
    raise exception 'Server authorization required' using errcode='42501';
  end if;
  if jsonb_typeof(payload) is distinct from 'object' then
    raise exception 'Invalid server request' using errcode='23514';
  end if;
  if action='health' then return '{"ready":true}'::jsonb; end if;
  target := (payload->>'workspace')::uuid;
  actor := (payload->>'user')::uuid;
  select role into member_role from public.workspace_members
    where workspace_id=target and user_id=actor for share;
  if not found then raise exception 'Workspace membership required' using errcode='42501'; end if;
  if action='active' then
    select coalesce(jsonb_agg(cc.id order by cc.id),'[]'::jsonb) into result
      from public.channel_connections cc
      join private.facebook_credentials m on m.connection_id=cc.id
      join private.facebook_content_credentials c on c.connection_id=cc.id
      where cc.workspace_id=target and cc.channel='Facebook' and cc.status='connected'
        and m.authorization_id=c.messenger_authorization_id
        and (m.expires_at is null or m.expires_at>now())
        and (c.expires_at is null or c.expires_at>now());
    return result;
  end if;
  if action in ('begin','consume','bind','disconnect') and member_role<>'owner' then
    raise exception 'Only owners can manage Facebook content access' using errcode='42501';
  end if;
  if action='bind' then
    person := payload->>'provider_user_id';
    expiry := (payload->>'expires_at')::timestamptz;
    if coalesce(person,'') !~ '^[0-9]{1,40}$' or payload->>'encrypted_token' is null
       or (expiry is not null and (not isfinite(expiry) or expiry<=clock_timestamp())) then
      raise exception 'Invalid content grant' using errcode='23514';
    end if;
    -- Same lock and lock order as facebook_server('deauthorize').
    perform pg_advisory_xact_lock(hashtextextended('facebook:person:'||person,0));
  end if;
  select * into page from public.channel_connections
    where workspace_id=target and channel='Facebook' and id=(payload->>'connection')::uuid for update;
  if not found then raise exception 'Facebook Page not found' using errcode='42501'; end if;

  if action='disconnect' then
    delete from private.facebook_content_signup where connection_id=page.id;
    delete from private.facebook_content_credentials where connection_id=page.id;
    return 'true'::jsonb;
  elsif action='reauthorize' then
    delete from private.facebook_content_credentials where connection_id=page.id
      and authorization_id=(payload->>'authorization_id')::uuid;
    return jsonb_build_object('updated',found);
  elsif action='finish' then
    -- A provider response may arrive after permission revocation. Record only
    -- the outcome of this actor's original claim, never grant another attempt.
    select * into op from private.facebook_content_operations
      where id=(payload->>'request')::uuid and connection_id=page.id and actor_id=actor
        and authorization_id=(payload->>'authorization_id')::uuid for update;
    if not found then raise exception 'Content claim does not match' using errcode='23514'; end if;
    if member_role='viewer' or (op.kind='photo' and member_role<>'owner') then
      raise exception 'Content write access required' using errcode='42501';
    end if;
    if op.status='sending' then
      if coalesce(payload->>'status','') not in ('completed','failed','unknown') then
        raise exception 'Invalid content result' using errcode='23514';
      end if;
      update private.facebook_content_operations set status=payload->>'status',updated_at=clock_timestamp(),
        provider_id=case when payload->>'status'='completed' then payload->>'provider_id' end
        where id=op.id returning * into op;
    end if;
    return private.facebook_content_result(op);
  end if;

  select * into messenger from private.facebook_credentials where connection_id=page.id;
  if not found or page.status<>'connected' or messenger.expires_at<=clock_timestamp() then
    raise exception 'Reconnect Messenger' using errcode='23514';
  end if;
  if action='begin' then
    if coalesce(payload->>'state_hash','') !~ '^[0-9a-f]{64}$' then
      raise exception 'Invalid connection state' using errcode='23514';
    end if;
    insert into private.facebook_content_signup(connection_id,workspace_id,user_id,messenger_authorization_id,state_hash)
      values(page.id,target,actor,messenger.authorization_id,payload->>'state_hash')
      on conflict(connection_id) do update set user_id=excluded.user_id,
        messenger_authorization_id=excluded.messenger_authorization_id,state_hash=excluded.state_hash,
        created_at=now(),consumed_at=null;
    return 'true'::jsonb;
  elsif action='consume' then
    update private.facebook_content_signup set consumed_at=clock_timestamp()
      where connection_id=page.id and user_id=actor and state_hash=payload->>'state_hash'
        and messenger_authorization_id=messenger.authorization_id and consumed_at is null
        and created_at>clock_timestamp()-interval '10 minutes';
    if not found then raise exception 'Content signup expired or was already used' using errcode='23514'; end if;
    return jsonb_build_object('page_id',page.external_account_id,'authorization_id',messenger.authorization_id);
  elsif action='bind' then
    if page.external_account_id is distinct from payload->>'page_id'
       or messenger.authorization_id is distinct from (payload->>'authorization_id')::uuid then
      raise exception 'Facebook Page authorization changed' using errcode='23514';
    end if;
    delete from private.facebook_content_signup s
      where s.connection_id=page.id and s.user_id=actor and s.state_hash=payload->>'state_hash'
        and s.consumed_at is not null and s.messenger_authorization_id=messenger.authorization_id
        and s.created_at>clock_timestamp()-interval '10 minutes'
        and not exists (select 1 from private.facebook_revocations
          where person_hash=sha256(convert_to(person,'UTF8')) and revoked_at>=s.created_at);
    if not found then raise exception 'Content signup expired or was already used' using errcode='23514'; end if;
    insert into private.facebook_content_credentials
      (connection_id,workspace_id,user_id,messenger_authorization_id,person_hash,encrypted_token,expires_at)
      values(page.id,target,actor,messenger.authorization_id,sha256(convert_to(person,'UTF8')),
             payload->>'encrypted_token',expiry)
      on conflict(connection_id) do update set user_id=excluded.user_id,
        messenger_authorization_id=excluded.messenger_authorization_id,authorization_id=excluded.authorization_id,
        person_hash=excluded.person_hash,encrypted_token=excluded.encrypted_token,expires_at=excluded.expires_at
      returning * into grant_row;
    return jsonb_build_object('page_id',page.external_account_id,'authorization_id',grant_row.authorization_id);
  end if;

  select * into grant_row from private.facebook_content_credentials where connection_id=page.id;
  if not found or grant_row.messenger_authorization_id<>messenger.authorization_id
     or grant_row.expires_at<=clock_timestamp() then
    raise exception 'Reconnect Facebook content' using errcode='23514';
  end if;
  if (action<>'context' or payload ? 'authorization_id')
     and grant_row.authorization_id is distinct from (payload->>'authorization_id')::uuid then
    raise exception 'Facebook content authorization changed' using errcode='23514';
  end if;
  if action='context' then
    return jsonb_build_object('page_id',page.external_account_id,'authorization_id',grant_row.authorization_id,
                              'encrypted_token',grant_row.encrypted_token);
  elsif action='operations' then
    select coalesce(jsonb_agg(private.facebook_content_result(recent::private.facebook_content_operations) order by recent.created_at desc,recent.id desc),
                    '[]'::jsonb) into result
      from (select * from private.facebook_content_operations where connection_id=page.id
            order by created_at desc,id desc limit 20) recent;
    return result;
  elsif action='claim' then
    request_id := (payload->>'request')::uuid;
    if request_id is null or coalesce(payload->>'kind','') not in ('photo','reply')
       or coalesce(payload->>'fingerprint','') !~ '^[0-9a-f]{64}$' then
      raise exception 'Invalid content request' using errcode='23514';
    end if;
    if member_role='viewer' or (payload->>'kind'='photo' and member_role<>'owner') then
      raise exception 'Content write access required' using errcode='42501';
    end if;
    perform pg_advisory_xact_lock(hashtextextended('facebook:operation:'||request_id::text,0));
    select * into op from private.facebook_content_operations where id=request_id;
    if found then
      if op.connection_id<>page.id or op.authorization_id<>grant_row.authorization_id
         or op.actor_id is distinct from actor or op.kind<>payload->>'kind' or op.fingerprint<>payload->>'fingerprint' then
        raise exception 'Content request ID already used' using errcode='23505';
      end if;
      return jsonb_build_object('claimed',false,'operation',private.facebook_content_result(op));
    end if;
    select count(*) filter(where created_at>now()-interval '1 minute'),
           count(*) filter(where kind=payload->>'kind') into recent_count,daily_count
      from private.facebook_content_operations
      where connection_id=page.id and created_at>now()-interval '24 hours';
    if recent_count>=20 or daily_count>=(case when payload->>'kind'='photo' then 50 else 500 end) then
      raise exception 'Facebook operation limit reached' using errcode='23514';
    end if;
    insert into private.facebook_content_operations
      (id,workspace_id,connection_id,authorization_id,actor_id,kind,fingerprint)
      values(request_id,target,page.id,grant_row.authorization_id,actor,payload->>'kind',payload->>'fingerprint')
      returning * into op;
    return jsonb_build_object('claimed',true,'operation',private.facebook_content_result(op));
  end if;
  raise exception 'Unknown Facebook content operation' using errcode='23514';
end $$;
revoke all on function public.facebook_content_server(text,jsonb) from public, anon, authenticated;
grant execute on function public.facebook_content_server(text,jsonb) to service_role;
