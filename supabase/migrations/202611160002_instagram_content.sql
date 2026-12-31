-- Content operations stay private. Every server call checks membership and the connection.
alter table private.instagram_credentials add column granted_scopes text[] not null default '{}';
create table private.instagram_operations (
  id uuid primary key,
  workspace_id uuid not null references public.workspaces on delete cascade,
  connection_id uuid not null references public.channel_connections on delete cascade,
  authorization_id uuid not null,
  actor_id uuid references auth.users on delete set null,
  kind text not null check(kind in ('photo','reply','visibility')),
  fingerprint text not null check(fingerprint ~ '^[0-9a-f]{64}$'),
  details jsonb not null default '{}'::jsonb check(jsonb_typeof(details)='object' and octet_length(details::text)<12000),
  status text not null default 'preparing' check(status in ('preparing','processing','ready','publishing','completed','failed','unknown')),
  container_id text,
  provider_id text,
  error_code text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index instagram_operations_connection_date on private.instagram_operations(connection_id,created_at desc);
alter table private.instagram_operations enable row level security;
revoke all on private.instagram_operations from public,anon,authenticated;

create function public.instagram_content_server(action text,payload jsonb default '{}'::jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare cc public.channel_connections; cred private.instagram_credentials; op private.instagram_operations;
  member_role text; target uuid; actor uuid; operation_kind text; permitted boolean; result jsonb;
begin
  if coalesce(nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'role','')<>'service_role' then
    raise exception 'Server authorization required' using errcode='42501';
  end if;
  if action='health' then return '{"ready":true}'::jsonb; end if;
  target=(payload->>'workspace')::uuid; actor=(payload->>'user')::uuid;
  select role into member_role from public.workspace_members where workspace_id=target and user_id=actor;
  if member_role is null then raise exception 'Workspace access denied' using errcode='42501'; end if;
  select * into cc from public.channel_connections where workspace_id=target and id=(payload->>'connection')::uuid and channel='Instagram' for update;
  if not found then raise exception 'Connection not found' using errcode='42501'; end if;
  select * into cred from private.instagram_credentials where connection_id=cc.id;
  if action='grant_scopes' then
    if member_role<>'owner' or cc.status<>'connecting' or cred.authorization_id is distinct from (payload->>'authorization_id')::uuid then raise exception 'Connection changed' using errcode='42501'; end if;
    update private.instagram_credentials set granted_scopes=array(select jsonb_array_elements_text(payload->'scopes')) where connection_id=cc.id;
    return '{"saved":true}'::jsonb;
  end if;
  if action='list' then
    select coalesce(jsonb_agg(to_jsonb(recent)-'fingerprint'-'authorization_id'), '[]'::jsonb) into result
      from (select * from private.instagram_operations where connection_id=cc.id order by created_at desc limit 20) recent;
    return result;
  end if;
  if action='get' then
    select * into op from private.instagram_operations where id=(payload->>'request')::uuid and connection_id=cc.id;
    if not found then raise exception 'Operation not found' using errcode='23514'; end if;
    return to_jsonb(op)-'fingerprint'-'authorization_id';
  end if;
  if cc.status<>'connected' or cred.connection_id is null or cred.expires_at<=now() then raise exception 'Reconnect Instagram' using errcode='23514'; end if;
  if payload ? 'authorization_id' and cred.authorization_id is distinct from (payload->>'authorization_id')::uuid then raise exception 'Connection changed' using errcode='42501'; end if;
  if action='context' then
    return jsonb_build_object('account_id',cc.external_account_id,'authorization_id',cred.authorization_id,'encrypted_token',cred.encrypted_token,'scopes',cred.granted_scopes);
  end if;
  if action='reserve' then
    operation_kind=payload->>'kind';
    if member_role='viewer' or (operation_kind='photo' and member_role<>'owner') then raise exception 'Role does not allow this action' using errcode='42501'; end if;
    if not ((case when operation_kind='photo' then 'instagram_business_content_publish' else 'instagram_business_manage_comments' end)=any(cred.granted_scopes)) then raise exception 'Reconnect with the required permission' using errcode='42501'; end if;
    select * into op from private.instagram_operations where id=(payload->>'request')::uuid for update;
    if found then
      if op.connection_id<>cc.id or op.actor_id is distinct from actor or op.fingerprint<>payload->>'fingerprint' or op.kind<>operation_kind then raise exception 'Request ID already used' using errcode='23514'; end if;
      return jsonb_build_object('created',false,'operation',to_jsonb(op)-'fingerprint'-'authorization_id');
    end if;
    if (select count(*) from private.instagram_operations where connection_id=cc.id and created_at>now()-interval '1 minute')>=20
       or (select count(*) from private.instagram_operations where connection_id=cc.id and kind='photo' and created_at>now()-interval '24 hours')>=50 then
      raise exception 'Instagram operation limit reached' using errcode='23514';
    end if;
    insert into private.instagram_operations(id,workspace_id,connection_id,authorization_id,actor_id,kind,fingerprint,details)
      values((payload->>'request')::uuid,target,cc.id,cred.authorization_id,actor,operation_kind,payload->>'fingerprint',coalesce(payload->'details','{}'::jsonb)) returning * into op;
    return jsonb_build_object('created',true,'operation',to_jsonb(op)-'fingerprint'-'authorization_id');
  end if;
  select * into op from private.instagram_operations where id=(payload->>'request')::uuid and connection_id=cc.id for update;
  if not found or op.authorization_id<>cred.authorization_id then raise exception 'Operation belongs to an earlier connection' using errcode='23514'; end if;
  if member_role='viewer' or (op.kind='photo' and member_role<>'owner') then raise exception 'Role does not allow this action' using errcode='42501'; end if;
  if action='claim_publish' then
    if op.kind<>'photo' then raise exception 'Not a photo operation' using errcode='23514'; end if;
    permitted=op.status='ready';
    if permitted then update private.instagram_operations set status='publishing',updated_at=now() where id=op.id returning * into op; end if;
    return jsonb_build_object('claimed',permitted,'operation',to_jsonb(op)-'fingerprint'-'authorization_id');
  end if;
  if action='finish' then
    permitted=(op.status='preparing' and payload->>'status' in ('processing','completed','failed','unknown'))
      or (op.status='processing' and payload->>'status' in ('ready','failed','unknown'))
      or (op.status='publishing' and payload->>'status' in ('completed','failed','unknown'));
    if permitted then
      update private.instagram_operations set status=payload->>'status',container_id=coalesce(payload->>'container_id',container_id),
        provider_id=coalesce(payload->>'provider_id',provider_id),error_code=left(payload->>'error_code',80),updated_at=now()
        where id=op.id returning * into op;
    end if;
    return to_jsonb(op)-'fingerprint'-'authorization_id';
  end if;
  raise exception 'Unknown content operation' using errcode='23514';
end $$;
revoke all on function public.instagram_content_server(text,jsonb) from public,anon,authenticated;
do $$ begin if exists(select 1 from pg_roles where rolname='service_role') then grant execute on function public.instagram_content_server(text,jsonb) to service_role;end if;end $$;
