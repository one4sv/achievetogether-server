-- Requires oneacc_foundation.sql. No Supabase Auth.
begin;
create table public.oneacc_telegram_transactions (
    state_hash text primary key check (state_hash ~ '^[0-9a-f]{64}$'),
    browser_hash text not null check (browser_hash ~ '^[0-9a-f]{64}$'),
    nonce text not null,
    verifier text not null,
    at_user_id uuid not null references public.users(id) on delete cascade,
    at_session_id uuid not null references public.at_user_sessions(id) on delete cascade,
    auth_version integer not null,
    created_at timestamptz not null default now(),
    expires_at timestamptz not null,
    used_at timestamptz,
    linked_at timestamptz,
    check (expires_at > created_at and expires_at <= created_at + interval '10 minutes 5 seconds')
);
create index oneacc_telegram_transactions_expiry on public.oneacc_telegram_transactions(expires_at);
alter table public.oneacc_telegram_transactions enable row level security;
revoke all on public.oneacc_telegram_transactions from public, anon, authenticated;
grant select, insert, update, delete on public.oneacc_telegram_transactions to service_role;

-- Invoker uses backend service_role; never callable by browser roles.
create function public.oneacc_finish_telegram_link(
    p_state_hash text, p_browser_hash text, p_subject text, p_phone text
) returns uuid language plpgsql security invoker set search_path = '' as $$
declare
    t public.oneacc_telegram_transactions%rowtype;
    account_id uuid;
begin
    select * into t from public.oneacc_telegram_transactions
    where state_hash = p_state_hash and browser_hash = p_browser_hash
      and used_at is not null and linked_at is null and expires_at > now()
    for update;
    if not found then raise exception 'Invalid or expired transaction'; end if;
    -- Serialize against account deletion and password changes.
    perform 1 from public.users u where u.id=t.at_user_id
      and u.auth_version=t.auth_version and u.deletion_requested_at is null for update;
    if not found then raise exception 'Account no longer active'; end if;
    perform 1 from public.at_user_sessions s where s.id=t.at_session_id
      and s.user_id=t.at_user_id and s.revoked_at is null and s.expires_at > now() for update;
    if not found then raise exception 'Session no longer active'; end if;
    if p_subject is null or length(p_subject) not between 1 and 255
       or p_phone is null or p_phone !~ '^\+[1-9][0-9]{7,14}$' then
        raise exception 'Invalid identity';
    end if;
    insert into public.oneacc_accounts(id, at_user_id, account_kind)
    values(t.at_user_id, t.at_user_id, 'legacy')
    on conflict (at_user_id) do nothing;
    -- Do not overwrite another existing link or changed phone. Rebinding is a separate flow.
    update public.oneacc_accounts set
      telegram_subject=p_subject, telegram_linked_at=coalesce(telegram_linked_at,now()),
      phone_e164=p_phone, phone_verified_at=coalesce(phone_verified_at,now()),
      account_kind='standard', updated_at=now()
    where at_user_id=t.at_user_id
      and (telegram_subject is null or telegram_subject=p_subject)
      and (phone_e164 is null or phone_e164=p_phone)
    returning id into account_id;
    if not found then raise exception 'Identity already linked differently'; end if;
    update public.oneacc_telegram_transactions set linked_at=now()
    where state_hash=t.state_hash;
    return account_id;
end $$;
revoke all on function public.oneacc_finish_telegram_link(text,text,text,text) from public, anon, authenticated;
grant execute on function public.oneacc_finish_telegram_link(text,text,text,text) to service_role;
commit;
