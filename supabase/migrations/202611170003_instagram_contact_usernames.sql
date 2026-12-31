-- Enrich generated Instagram contact labels from verified conversation peers.
-- Keep the existing public RPC and its service-role-only privilege boundary;
-- all prior actions retain their unchanged implementation.
alter function public.instagram_unified_server(text,jsonb) rename to instagram_unified_before_contact_usernames;
alter function public.instagram_unified_before_contact_usernames(text,jsonb) set schema private;
revoke all on function private.instagram_unified_before_contact_usernames(text,jsonb) from public,anon,authenticated,service_role;

create function public.instagram_unified_server(action text,payload jsonb default '{}'::jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare binding private.instagram_unified_credentials; target uuid; actor uuid; changed integer=0;
begin
  if coalesce(nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'role','')<>'service_role' then raise exception 'Server authorization required' using errcode='42501';end if;
  if action='health' then return private.instagram_unified_before_contact_usernames(action,payload)||'{"contact_usernames_ready":true}'::jsonb;end if;
  if action is distinct from 'profiles' then return private.instagram_unified_before_contact_usernames(action,payload);end if;
  if payload is null or jsonb_typeof(payload)<>'object' or jsonb_typeof(payload->'profiles') is distinct from 'array' then raise exception 'Invalid Instagram profiles' using errcode='23514';end if;
  if jsonb_array_length(payload->'profiles')>20 or exists(select 1 from jsonb_array_elements(payload->'profiles') p where jsonb_typeof(p)<>'object' or coalesce(p->>'id','') !~ '^[0-9]{5,40}$' or coalesce(p->>'username','') !~ '^[A-Za-z0-9._]{1,30}$')
    or (select count(distinct p->>'id') from jsonb_array_elements(payload->'profiles') p)<>jsonb_array_length(payload->'profiles') then raise exception 'Invalid Instagram profiles' using errcode='23514';end if;
  target=(payload->>'workspace')::uuid;actor=(payload->>'user')::uuid;
  perform 1 from public.workspace_members where workspace_id=target and user_id=actor and role<>'viewer' for share;
  if not found then raise exception 'Workspace write access required' using errcode='42501';end if;
  perform 1 from public.channel_connections where id=(payload->>'connection')::uuid and workspace_id=target and channel='Instagram' and external_account_id=payload->>'account_id' for update;
  if not found then raise exception 'Instagram connection does not match' using errcode='23514';end if;
  select * into binding from private.instagram_unified_credentials where connection_id=(payload->>'connection')::uuid and workspace_id=target;
  if not found or binding.account_id is distinct from payload->>'account_id' or binding.parent_app_id is distinct from payload->>'parent_app_id'
    or binding.authorization_id is distinct from (payload->>'authorization_id')::uuid or binding.status<>'connected' or binding.expires_at<=now() or binding.encrypted_token is null then raise exception 'Instagram authorization changed' using errcode='23514';end if;
  -- Compare-and-set protects concurrent human edits. Only an already existing
  -- conversation in this exact connection can supply a contact; no new records,
  -- recipient identifiers or conversation relationships are created or changed.
  update public.contacts contact set name='@'||(profile.value->>'username')
    from public.conversations conversation,jsonb_array_elements(payload->'profiles') profile(value)
    where conversation.workspace_id=target and conversation.connection_id=binding.connection_id
      and conversation.external_participant=profile.value->>'id' and conversation.external_participant<>binding.account_id
      and contact.workspace_id=target and contact.id=conversation.contact_id
      and contact.name='Instagram user '||conversation.external_participant;
  get diagnostics changed=row_count;
  return jsonb_build_object('updated',changed);
end $$;
revoke all on function public.instagram_unified_server(text,jsonb) from public,anon,authenticated;
grant execute on function public.instagram_unified_server(text,jsonb) to service_role;
