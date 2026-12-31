-- A failed or unsupported lookup should not repeat on every inbox refresh.
-- Keep one attempt per thread, with no extra copy of credentials or profile data.
create table private.facebook_contact_attempts (
  thread_id uuid primary key references public.conversations on delete cascade,
  connection_id uuid not null references private.facebook_credentials(connection_id) on delete cascade,
  authorization_id uuid not null,
  message_id uuid not null references public.messages on delete cascade,
  actor_id uuid not null references auth.users on delete cascade,
  claimed_at timestamptz not null default clock_timestamp()
);
create index facebook_contact_attempts_connection on private.facebook_contact_attempts(connection_id);
alter table private.facebook_contact_attempts enable row level security;
revoke all on private.facebook_contact_attempts from public, anon, authenticated, service_role;

create function public.facebook_contact_names(action text, payload jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  target uuid;
  actor uuid;
  items jsonb;
  item jsonb;
  thread_ids uuid[];
  uuid_format constant text := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
  peer record;
  mid text;
  claims jsonb := '[]'::jsonb;
  changed integer := 0;
begin
  if (nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'role') is distinct from 'service_role' then
    raise exception 'Server authorization required' using errcode='42501';
  end if;
  if action is null or action not in ('claim','apply') or jsonb_typeof(payload) is distinct from 'object' then
    raise exception 'Invalid Facebook profile request' using errcode='23514';
  end if;
  target := (payload->>'workspace')::uuid;
  actor := (payload->>'user')::uuid;
  perform 1 from public.workspace_members where workspace_id=target and user_id=actor
    and role in ('owner','member') for share;
  if not found then raise exception 'Workspace write access required' using errcode='42501'; end if;

  items := case when action='claim' then payload->'threads' else payload->'profiles' end;
  if jsonb_typeof(items) is distinct from 'array' or jsonb_array_length(items)>25 then
    raise exception 'Invalid Facebook profile batch' using errcode='23514';
  end if;
  if action='claim' then
    if exists (select 1 from jsonb_array_elements(items) p
      where jsonb_typeof(p)<>'string' or (p #>> '{}') !~ uuid_format) then
      raise exception 'Invalid Facebook thread' using errcode='23514';
    end if;
    thread_ids := array(select value::uuid from jsonb_array_elements_text(items));
  else
    if exists (select 1 from jsonb_array_elements(items) p
      where jsonb_typeof(p)<>'object'
        or coalesce(p->>'thread','') !~ uuid_format
        or coalesce(p->>'connection','') !~ uuid_format
        or coalesce(p->>'authorization_id','') !~ uuid_format
        or jsonb_typeof(p->'page_id') is distinct from 'string' or p->>'page_id' !~ '^[0-9]{5,40}$'
        or jsonb_typeof(p->'participant') is distinct from 'string' or p->>'participant' !~ '^[0-9]{5,40}$'
        or jsonb_typeof(p->'message_id') is distinct from 'string'
        or length(p->>'message_id') not between 1 and 1000 or p->>'message_id' ~ '[[:space:][:cntrl:]]'
        or jsonb_typeof(p->'name') is distinct from 'string' or length(trim(p->>'name')) not between 1 and 300
        or p->>'name' ~ '[[:cntrl:]]' or trim(p->>'name')='Facebook user '||(p->>'participant')) then
      raise exception 'Invalid Facebook profile' using errcode='23514';
    end if;
    thread_ids := array(select (value->>'thread')::uuid from jsonb_array_elements(items));
  end if;
  if (select count(distinct id) from unnest(thread_ids) id)<>cardinality(thread_ids) then
    raise exception 'Duplicate Facebook thread' using errcode='23514';
  end if;

  -- Serialize short database operations with inbound delivery, disconnect
  -- and grant rotation in the same Page order as facebook_inbound. Never
  -- hold these locks during the remote lookup between claim and apply.
  perform 1 from public.channel_connections cc
    where cc.workspace_id=target and cc.channel='Facebook' and cc.status='connected'
      and cc.id in (select connection_id from public.conversations where workspace_id=target and id=any(thread_ids))
    order by cc.id for update;

  for peer in
    select t.id as thread, t.contact_id, t.external_participant as participant, cc.id as connection,
      cc.external_account_id as page_id, cred.authorization_id, cred.encrypted_token,
      msg.id as message_row, msg.provider_message_id
    from public.conversations t
    join public.channel_connections cc on cc.workspace_id=t.workspace_id and cc.id=t.connection_id
    join private.facebook_credentials cred on cred.connection_id=cc.id
    join public.contacts c on c.workspace_id=t.workspace_id and c.id=t.contact_id
    cross join lateral (
      select m.id, m.provider_message_id from public.messages m
      where m.workspace_id=t.workspace_id and m.conversation_id=t.id and m.direction='inbound'
      order by m.created_at desc,m.id desc limit 1
    ) msg
    where t.workspace_id=target and t.id=any(thread_ids)
      and cc.channel='Facebook' and cc.status='connected'
      and (cred.expires_at is null or cred.expires_at>clock_timestamp())
      and t.external_participant ~ '^[0-9]{5,40}$' and t.external_participant<>cc.external_account_id
      and c.name='Facebook user '||t.external_participant
      and starts_with(msg.provider_message_id,'facebook:'||cc.external_account_id||':')
    order by t.id for share of t,cred
  loop
    mid := substr(peer.provider_message_id,length('facebook:'||peer.page_id||':')+1);
    if length(mid) not between 1 and 1000 or mid ~ '[[:space:][:cntrl:]]' then continue; end if;
    if action='claim' then
      insert into private.facebook_contact_attempts as prior
        (thread_id,connection_id,authorization_id,message_id,actor_id)
        values(peer.thread,peer.connection,peer.authorization_id,peer.message_row,actor)
      on conflict(thread_id) do update set connection_id=excluded.connection_id,
        authorization_id=excluded.authorization_id,message_id=excluded.message_id,
        actor_id=excluded.actor_id,claimed_at=excluded.claimed_at
        where prior.authorization_id<>excluded.authorization_id or prior.message_id<>excluded.message_id
          or prior.claimed_at<=clock_timestamp()-interval '1 hour';
      if found then
        claims := claims || jsonb_build_object('thread',peer.thread,'connection',peer.connection,
          'authorization_id',peer.authorization_id,'page_id',peer.page_id,'participant',peer.participant,
          'message_id',mid,'encrypted_token',peer.encrypted_token);
      end if;
    else
      select value into item from jsonb_array_elements(items)
        where (value->>'thread')::uuid=peer.thread and (value->>'connection')::uuid=peer.connection
          and (value->>'authorization_id')::uuid=peer.authorization_id and value->>'page_id'=peer.page_id
          and value->>'participant'=peer.participant and value->>'message_id'=mid;
      if not found then continue; end if;
      delete from private.facebook_contact_attempts
        where thread_id=peer.thread and connection_id=peer.connection and actor_id=actor
          and authorization_id=peer.authorization_id and message_id=peer.message_row
          and claimed_at>clock_timestamp()-interval '1 hour';
      if not found then continue; end if;
      -- Compare again at write time so a teammate's edit always wins.
      update public.contacts set name=trim(item->>'name')
        where workspace_id=target and id=peer.contact_id and name='Facebook user '||peer.participant;
      if found then changed := changed+1; end if;
    end if;
  end loop;
  if action='claim' then return claims; end if;
  return jsonb_build_object('updated',changed);
end $$;
revoke all on function public.facebook_contact_names(text,jsonb) from public, anon, authenticated;
grant execute on function public.facebook_contact_names(text,jsonb) to service_role;
