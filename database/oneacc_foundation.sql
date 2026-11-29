-- ONE4SV-105: additive identity registry. Apply only after a verified backup.
-- Existing AT authentication remains authoritative until SSO cutover.
begin;
create table public.oneacc_accounts (
    id uuid primary key default gen_random_uuid(),
    at_user_id uuid unique references public.users(id) on delete set null,
    account_kind text not null default 'legacy' check (account_kind in ('legacy', 'test', 'standard')),
    phone_e164 text unique check (phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
    phone_verified_at timestamptz,
    telegram_subject text unique,
    telegram_linked_at timestamptz,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    check ((phone_e164 is null) = (phone_verified_at is null)),
    check ((telegram_subject is null) = (telegram_linked_at is null)),
    check (account_kind <> 'standard' or phone_e164 is not null)
);
alter table public.oneacc_accounts enable row level security;
revoke all on public.oneacc_accounts from public, anon, authenticated;
grant select, insert, update, delete on public.oneacc_accounts to service_role;

-- Preserve UUIDs; do not copy passwords, alter account roles or revoke sessions.
insert into public.oneacc_accounts (id, at_user_id, account_kind)
select id, id, 'legacy' from public.users;
do $$
begin
    if exists (
        select 1 from public.users u
        left join public.oneacc_accounts a on a.at_user_id = u.id and a.id = u.id
        where a.id is null
    ) then
        raise exception 'oneAcc UUID backfill incomplete';
    end if;
end $$;
commit;
