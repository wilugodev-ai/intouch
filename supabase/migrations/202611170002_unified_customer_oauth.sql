-- Customer-selected Unified Login messaging. Private state never stores an OAuth
-- code or plaintext token. The service verifies Meta's grant before staging it;
-- only assets from that verified grant can be committed to an owner's workspace.
alter table private.instagram_unified_credentials drop constraint instagram_unified_credentials_account_id_check;
alter table private.instagram_unified_credentials add constraint instagram_unified_credentials_account_id_check check(account_id ~ '^[0-9]{5,40}$');

create table private.instagram_unified_epochs (
  workspace_id uuid primary key references public.workspaces on delete cascade,
  generation bigint not null default 0 check(generation>=0)
);
create table private.instagram_unified_signup (
  state_hash text primary key check(state_hash ~ '^[0-9a-f]{64}$'),
  workspace_id uuid not null references public.workspaces on delete cascade,
  user_id uuid not null references auth.users on delete cascade,
  generation bigint not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now()+interval '10 minutes',
  consumed_at timestamptz,
  prepared_at timestamptz,
  invalidated_at timestamptz,
  check(expires_at>created_at and expires_at<=created_at+interval '10 minutes')
);
create index instagram_unified_signup_owner on private.instagram_unified_signup(workspace_id,user_id,created_at);
create table private.instagram_unified_pending (
  selection_id uuid primary key,
  state_hash text not null unique references private.instagram_unified_signup on delete cascade,
  workspace_id uuid not null references public.workspaces on delete cascade,
  user_id uuid not null references auth.users on delete cascade,
  generation bigint not null,
  parent_app_id text not null check(parent_app_id='3298543490345785'),
  config_id text not null check(config_id='1848538686298754'),
  system_user_id text not null check(system_user_id ~ '^[0-9]{5,40}$'),
  client_business_id text not null check(client_business_id ~ '^[0-9]{5,40}$'),
  expires_at timestamptz not null,
  selection_expires_at timestamptz not null,
  scopes text[] not null check(scopes @> array['instagram_basic','instagram_manage_messages'] and scopes <@ array['instagram_basic','instagram_manage_messages','public_profile']),
  accounts jsonb not null check(jsonb_typeof(accounts)='array' and jsonb_array_length(accounts) between 1 and 100),
  encrypted_token text not null check(length(encrypted_token) between 30 and 20000),
  created_at timestamptz not null default now(),
  check(selection_expires_at<=created_at+interval '10 minutes')
);
create index instagram_unified_pending_expiry on private.instagram_unified_pending(selection_expires_at);

-- Parent signed-request user_id identifies a PERSON, not a business system user.
-- Requests remain unmatched until an operator verifies ownership and actual work.
-- Never join this ID to system_user_id, client_business_id, or an Instagram ID.
create table private.instagram_unified_privacy_requests (
  id uuid primary key default gen_random_uuid(),
  parent_app_id text not null check(parent_app_id='3298543490345785'),
  person_id text not null check(person_id ~ '^[0-9]{5,40}$'),
  kind text not null check(kind in ('deauthorize','delete')),
  whatsapp_request_id uuid references private.whatsapp_deletions,
  status text not null default 'pending' check(status in ('pending','completed')),
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  reviewed_by text,
  resolution text check(resolution in ('deleted','revoked','no_matching_data')),
  review_notes text,
  check(status='pending' or (completed_at is not null and reviewed_by is not null and length(trim(reviewed_by)) between 3 and 200 and resolution is not null and review_notes is not null and length(trim(review_notes)) between 20 and 4000))
);
create unique index instagram_unified_privacy_pending_person on private.instagram_unified_privacy_requests(parent_app_id,person_id,kind) where status='pending';
alter table private.instagram_unified_epochs enable row level security;
alter table private.instagram_unified_signup enable row level security;
alter table private.instagram_unified_pending enable row level security;
alter table private.instagram_unified_privacy_requests enable row level security;
revoke all on private.instagram_unified_epochs,private.instagram_unified_signup,private.instagram_unified_pending,private.instagram_unified_privacy_requests from public,anon,authenticated,service_role;

create function private.instagram_unified_cleanup() returns void language plpgsql security definer set search_path='' as $$
begin
  -- Bound work per request; no expired encrypted grant is ever returned or used.
  delete from private.instagram_unified_pending where selection_id in (
    select selection_id from private.instagram_unified_pending where selection_expires_at<=now() or expires_at<=now() order by selection_expires_at limit 1000
  );
  delete from private.instagram_unified_signup where state_hash in (
    select state_hash from private.instagram_unified_signup where expires_at<=now() order by expires_at limit 1000
  );
end $$;
revoke all on function private.instagram_unified_cleanup() from public,anon,authenticated,service_role;

create function public.instagram_unified_begin_signup(target uuid,nonce_hash text) returns boolean language plpgsql security definer set search_path='' as $$
declare epoch bigint;
begin
  if not private.is_owner(target) then raise exception 'Only workspace owners can connect Instagram' using errcode='42501';end if;
  if coalesce(nonce_hash,'') !~ '^[0-9a-f]{64}$' then raise exception 'Invalid connection state' using errcode='23514';end if;
  insert into private.instagram_unified_epochs(workspace_id) values(target) on conflict do nothing;
  select generation into epoch from private.instagram_unified_epochs where workspace_id=target for update;
  perform 1 from public.workspace_members where workspace_id=target and user_id=auth.uid() and role='owner' for share;
  if not found then raise exception 'Owner access was removed' using errcode='42501';end if;
  if (select count(*) from private.instagram_unified_signup where workspace_id=target and user_id=auth.uid() and created_at>now()-interval '10 minutes')>=5 then raise exception 'Please wait before starting another connection attempt' using errcode='23514';end if;
  perform private.instagram_unified_cleanup();
  update private.instagram_unified_signup set invalidated_at=now() where workspace_id=target and user_id=auth.uid() and invalidated_at is null;
  delete from private.instagram_unified_pending where workspace_id=target and user_id=auth.uid();
  insert into private.instagram_unified_signup(state_hash,workspace_id,user_id,generation) values(nonce_hash,target,auth.uid(),epoch);
  return true;
end $$;

create function public.instagram_unified_consume_signup(target uuid,nonce_hash text) returns boolean language plpgsql security definer set search_path='' as $$
declare epoch bigint;
begin
  if not private.is_owner(target) then raise exception 'Only workspace owners can connect Instagram' using errcode='42501';end if;
  select generation into epoch from private.instagram_unified_epochs where workspace_id=target for update;
  perform 1 from public.workspace_members where workspace_id=target and user_id=auth.uid() and role='owner' for share;
  if not found then raise exception 'Owner access was removed' using errcode='42501';end if;
  update private.instagram_unified_signup set consumed_at=now() where state_hash=nonce_hash and workspace_id=target and user_id=auth.uid() and generation=epoch and expires_at>now() and consumed_at is null and invalidated_at is null;
  if not found then raise exception 'Connection attempt expired or was already used' using errcode='23514';end if;
  return true;
end $$;
revoke all on function public.instagram_unified_begin_signup(uuid,text),public.instagram_unified_consume_signup(uuid,text) from public,anon,service_role;
grant execute on function public.instagram_unified_begin_signup(uuid,text),public.instagram_unified_consume_signup(uuid,text) to authenticated;

create function public.instagram_unified_auth_server(action text,payload jsonb default '{}'::jsonb) returns jsonb language plpgsql security definer set search_path='' as $$
declare target uuid; actor uuid; epoch bigint; state private.instagram_unified_signup;
  pending private.instagram_unified_pending; cc public.channel_connections; binding private.instagram_unified_credentials;
  asset jsonb; result jsonb; expiry timestamptz; request_id uuid; current_binding boolean;
begin
  if coalesce(nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'role','')<>'service_role' then raise exception 'Server authorization required' using errcode='42501';end if;
  if payload is null or jsonb_typeof(payload)<>'object' then raise exception 'Invalid server request' using errcode='23514';end if;
  if action='health' then return '{"ready":true}'::jsonb;end if;
  if action='privacy_request' then
    if payload->>'parent_app_id' is distinct from '3298543490345785' or coalesce(payload->>'person_id','') !~ '^[0-9]{5,40}$' or coalesce(payload->>'kind','') not in ('deauthorize','delete') then raise exception 'Invalid privacy request' using errcode='23514';end if;
    if payload->>'whatsapp_request_id' is not null and not exists(select 1 from private.whatsapp_deletions where id=(payload->>'whatsapp_request_id')::uuid and provider_user_id=payload->>'person_id') then raise exception 'WhatsApp request does not match this person' using errcode='23514';end if;
    insert into private.instagram_unified_privacy_requests(parent_app_id,person_id,kind,whatsapp_request_id) values(payload->>'parent_app_id',payload->>'person_id',payload->>'kind',(payload->>'whatsapp_request_id')::uuid)
      on conflict(parent_app_id,person_id,kind) where status='pending' do update set whatsapp_request_id=coalesce(excluded.whatsapp_request_id,private.instagram_unified_privacy_requests.whatsapp_request_id) returning id into request_id;
    return jsonb_build_object('id',request_id,'status','pending');
  elsif action='privacy_status' then
    select jsonb_build_object('id',r.id,'status',case when r.status='completed' and (r.whatsapp_request_id is null or exists(select 1 from private.whatsapp_deletions w where w.id=r.whatsapp_request_id and w.status='completed')) then 'completed' else 'pending' end,'whatsapp_request_id',r.whatsapp_request_id) into result from private.instagram_unified_privacy_requests r where r.id=(payload->>'id')::uuid;
    return result;
  end if;
  target=(payload->>'workspace')::uuid;actor=(payload->>'user')::uuid;
  if action='content_connections' then
    if not exists(select 1 from public.workspace_members where workspace_id=target and user_id=actor) then raise exception 'Workspace membership required' using errcode='42501';end if;
    select coalesce(jsonb_agg(jsonb_build_object('connection_id',c.id,'connected',c.status='connected' and k.connection_id is not null and k.expires_at>now())),'[]'::jsonb) into result
      from public.channel_connections c left join private.instagram_credentials k on k.connection_id=c.id where c.workspace_id=target and c.channel='Instagram';
    return result;
  end if;
  if action not in ('prepare','selection','bind','activate') then raise exception 'Unknown Unified authorization operation' using errcode='23514';end if;
  -- Epoch first, then owner, state, account advisory and connection. Disconnect
  -- uses the same epoch/connection order, so a completed disconnect always wins.
  select generation into epoch from private.instagram_unified_epochs where workspace_id=target for update;
  perform 1 from public.workspace_members where workspace_id=target and user_id=actor and role='owner' for share;
  if not found then raise exception 'Only workspace owners can connect Instagram' using errcode='42501';end if;
  if action='prepare' then
    select * into state from private.instagram_unified_signup where state_hash=payload->>'state_hash' and workspace_id=target and user_id=actor for update;
    if not found or state.generation is distinct from epoch or state.expires_at<=now() or state.consumed_at is null or state.prepared_at is not null or state.invalidated_at is not null then raise exception 'Connection attempt expired or was already used' using errcode='23514';end if;
    if payload->>'parent_app_id' is distinct from '3298543490345785' or payload->>'config_id' is distinct from '1848538686298754' or payload->>'token_type' is distinct from 'SYSTEM_USER'
      or coalesce(payload->>'system_user_id','') !~ '^[0-9]{5,40}$' or coalesce(payload->>'client_business_id','') !~ '^[0-9]{5,40}$'
      or coalesce(length(payload->>'encrypted_token'),0) not between 30 and 20000 or nullif(payload->>'expires_at','') is null
      or jsonb_typeof(payload->'scopes') is distinct from 'array' or not coalesce(payload->'scopes' @> '["instagram_basic","instagram_manage_messages"]'::jsonb,false)
      or not coalesce(payload->'scopes' <@ '["instagram_basic","instagram_manage_messages","public_profile"]'::jsonb,false)
      or jsonb_typeof(payload->'accounts') is distinct from 'array' then raise exception 'Invalid verified Unified authorization' using errcode='23514';end if;
    expiry=(payload->>'expires_at')::timestamptz;
    if expiry<=now() or expiry>now()+interval '61 days' or jsonb_array_length(payload->'accounts') not between 1 and 100 then raise exception 'Invalid verified Unified authorization' using errcode='23514';end if;
    if exists(select 1 from jsonb_array_elements(payload->'accounts') a where jsonb_typeof(a)<>'object' or coalesce(a->>'id','') !~ '^[0-9]{5,40}$' or coalesce(a->>'username','') !~ '^[A-Za-z0-9._]{1,30}$')
      or (select count(distinct a->>'id') from jsonb_array_elements(payload->'accounts') a)<>jsonb_array_length(payload->'accounts') then raise exception 'Invalid or duplicate verified Instagram assets' using errcode='23514';end if;
    insert into private.instagram_unified_pending(selection_id,state_hash,workspace_id,user_id,generation,parent_app_id,config_id,system_user_id,client_business_id,expires_at,selection_expires_at,scopes,accounts,encrypted_token)
      values((payload->>'selection_id')::uuid,state.state_hash,target,actor,epoch,payload->>'parent_app_id',payload->>'config_id',payload->>'system_user_id',payload->>'client_business_id',expiry,least(state.expires_at,now()+interval '10 minutes',expiry),array(select jsonb_array_elements_text(payload->'scopes')),(select jsonb_agg(jsonb_build_object('id',a->>'id','username',a->>'username')) from jsonb_array_elements(payload->'accounts') a),payload->>'encrypted_token') returning * into pending;
    update private.instagram_unified_signup set prepared_at=now() where state_hash=state.state_hash;
    return jsonb_build_object('prepared',true,'selection_id',pending.selection_id,'selection_expires_at',pending.selection_expires_at);
  elsif action in ('selection','bind') then
    select * into pending from private.instagram_unified_pending where selection_id=(payload->>'selection')::uuid and workspace_id=target and user_id=actor for update;
    if not found then return null;end if;
    if pending.generation is distinct from epoch or pending.selection_expires_at<=now() or pending.expires_at<=now() or not exists(select 1 from private.instagram_unified_signup where state_hash=pending.state_hash and invalidated_at is null and expires_at>now() and generation=epoch) then
      delete from private.instagram_unified_pending where selection_id=pending.selection_id;return null;
    end if;
    if action='selection' then return to_jsonb(pending)-'state_hash'-'generation';end if;
    select value into asset from jsonb_array_elements(pending.accounts) where value->>'id'=payload->>'account_id';
    if not found then raise exception 'Selected account was not included in the verified grant' using errcode='23514';end if;
    if coalesce(length(payload->>'encrypted_token'),0) not between 30 and 20000 or payload->>'authorization_id' is null then raise exception 'Invalid encrypted account authorization' using errcode='23514';end if;
    perform pg_advisory_xact_lock(hashtextextended(asset->>'id',1));
    select * into cc from public.channel_connections where channel='Instagram' and external_account_id=asset->>'id' for update;
    if found and cc.workspace_id<>target then raise exception 'This account is already linked to another workspace' using errcode='23505';end if;
    if cc.id is null then
      insert into public.channel_connections(workspace_id,channel,external_account_id,display_name,status,connected_by) values(target,'Instagram',asset->>'id',asset->>'username','connected',actor) returning * into cc;
    end if;
    select * into binding from private.instagram_unified_credentials where connection_id=cc.id for update;
    current_binding=found;
    if current_binding then
      if binding.account_id<>asset->>'id' or binding.parent_app_id<>pending.parent_app_id or binding.config_id<>pending.config_id then raise exception 'The Unified messaging namespace cannot change' using errcode='23514';end if;
      if binding.authorization_id=(payload->>'authorization_id')::uuid then raise exception 'Use a new authorization for renewed credentials' using errcode='23514';end if;
    elsif exists(select 1 from public.conversations where connection_id=cc.id) then raise exception 'Existing Instagram conversations use a different messaging connection' using errcode='23514';end if;
    insert into private.instagram_unified_credentials(connection_id,workspace_id,account_id,parent_app_id,config_id,system_user_id,client_business_id,authorization_id,expires_at,scopes,encrypted_token,status,bound_by)
      values(cc.id,target,asset->>'id',pending.parent_app_id,pending.config_id,pending.system_user_id,pending.client_business_id,(payload->>'authorization_id')::uuid,pending.expires_at,pending.scopes,payload->>'encrypted_token','connected',actor)
      on conflict(connection_id) do update set system_user_id=excluded.system_user_id,client_business_id=excluded.client_business_id,authorization_id=excluded.authorization_id,expires_at=excluded.expires_at,scopes=excluded.scopes,encrypted_token=excluded.encrypted_token,status='connected',bound_by=excluded.bound_by,updated_at=now();
    -- A concurrent child content handshake must still complete its own activation.
    update public.channel_connections set display_name=asset->>'username',connected_by=actor,status=case when status='connecting' and exists(select 1 from private.instagram_credentials where connection_id=cc.id and expires_at>now()) then 'connecting' else 'connected' end where id=cc.id returning * into cc;
    delete from private.instagram_unified_pending where selection_id=pending.selection_id;
    return to_jsonb(cc)||jsonb_build_object('route','unified','messagingStatus','connected');
  else
    select * into cc from public.channel_connections where id=(payload->>'connection')::uuid and workspace_id=target and channel='Instagram' for update;
    if not found then raise exception 'Connection is not ready' using errcode='23514';end if;
    select * into binding from private.instagram_unified_credentials where connection_id=cc.id;
    if not found or binding.authorization_id is distinct from (payload->>'authorization_id')::uuid or binding.status<>'connected' or binding.expires_at<=now() or binding.encrypted_token is null then raise exception 'Connection authorization changed' using errcode='23514';end if;
    return to_jsonb(cc)||jsonb_build_object('route','unified','messagingStatus','connected');
  end if;
end $$;
revoke all on function public.instagram_unified_auth_server(text,jsonb) from public,anon,authenticated;
grant execute on function public.instagram_unified_auth_server(text,jsonb) to service_role;

create or replace function public.instagram_disconnect(target uuid,connection uuid) returns boolean language plpgsql security definer set search_path='' as $$
begin
  if not private.is_owner(target) then raise exception 'Only workspace owners can disconnect Instagram' using errcode='42501';end if;
  insert into private.instagram_unified_epochs(workspace_id) values(target) on conflict do nothing;
  perform 1 from private.instagram_unified_epochs where workspace_id=target for update;
  perform 1 from public.workspace_members where workspace_id=target and user_id=auth.uid() and role='owner' for share;
  if not found then raise exception 'Owner access was removed' using errcode='42501';end if;
  update public.channel_connections set status='disconnected' where workspace_id=target and id=connection and channel='Instagram';
  if not found then raise exception 'Connection not found' using errcode='23514';end if;
  update private.instagram_unified_epochs set generation=generation+1 where workspace_id=target;
  update private.instagram_unified_signup set invalidated_at=now() where workspace_id=target and invalidated_at is null;
  delete from private.instagram_unified_pending where workspace_id=target;
  delete from private.instagram_credentials where connection_id=connection;
  update private.instagram_unified_credentials set encrypted_token=null,status='disconnected',updated_at=now() where connection_id=connection and workspace_id=target;
  return true;
end $$;

-- Only a privileged, verified operator can complete the unmatched-person queue.
-- Notes must document the identity evidence and completed deletion/revocation or
-- the search proving no matching data. An API role cannot call this operation.
create function private.complete_instagram_unified_privacy_request(request uuid,operator text,outcome text,notes text) returns void language plpgsql security definer set search_path='' as $$
begin
  if coalesce(length(trim(operator)),0) not between 3 and 200 or coalesce(length(trim(notes)),0) not between 20 and 4000 or coalesce(outcome,'') not in ('deleted','revoked','no_matching_data') then raise exception 'Verified operator and completed-work evidence required' using errcode='23514';end if;
  update private.instagram_unified_privacy_requests set status='completed',completed_at=now(),reviewed_by=trim(operator),resolution=outcome,review_notes=trim(notes) where id=request and status='pending' and (kind='delete' and outcome in ('deleted','no_matching_data') or kind='deauthorize' and outcome in ('revoked','no_matching_data'));
  if not found then raise exception 'Pending privacy request not found or resolution does not match' using errcode='23514';end if;
end $$;
revoke all on function private.complete_instagram_unified_privacy_request(uuid,text,text,text) from public,anon,authenticated,service_role;
