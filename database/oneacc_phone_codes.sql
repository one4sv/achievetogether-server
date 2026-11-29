-- ONE4SV-105. Requires oneacc_foundation.sql; supersedes the unused OIDC linking migration.
-- Apply only after backup and isolated migration tests.
begin;
alter table public.oneacc_accounts
    add column telegram_user_id bigint unique,
    add column telegram_chat_id bigint unique,
    add constraint oneacc_bot_identity_pair check (
        (telegram_user_id is null and telegram_chat_id is null)
        or (telegram_user_id > 0 and telegram_chat_id = telegram_user_id)
    );

create table public.oneacc_phone_challenges (
    id uuid primary key,
    phone_e164 text not null check(phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
    start_hash text not null unique check(start_hash ~ '^[0-9a-f]{64}$'),
    browser_hash text not null check(browser_hash ~ '^[0-9a-f]{64}$'),
    telegram_user_id bigint,
    code_hash text check(code_hash ~ '^[0-9a-f]{64}$'),
    attempts integer not null default 0 check(attempts between 0 and 5),
    sends integer not null default 0 check(sends between 0 and 3),
    created_at timestamptz not null default now(),
    expires_at timestamptz not null default now() + interval '15 minutes',
    sent_at timestamptz,
    code_expires_at timestamptz,
    verified_at timestamptz,
    consumed_at timestamptz,
    canceled_at timestamptz
);
create index oneacc_phone_challenges_phone on public.oneacc_phone_challenges(phone_e164,created_at);
create index oneacc_phone_challenges_tg on public.oneacc_phone_challenges(telegram_user_id,created_at);
alter table public.oneacc_phone_challenges enable row level security;
revoke all on public.oneacc_phone_challenges from public, anon, authenticated;
grant select,insert,update,delete on public.oneacc_phone_challenges to service_role;

create function public.oneacc_begin_phone_challenge(p_id uuid,p_phone text,p_start text,p_browser text)
returns boolean language plpgsql security invoker set search_path='' as $$
begin
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('oneacc-phone:'||p_phone,0));
    if (select count(*) from public.oneacc_phone_challenges where phone_e164=p_phone and created_at>now()-interval '15 minutes') >= 3 then
        return false;
    end if;
    insert into public.oneacc_phone_challenges(id,phone_e164,start_hash,browser_hash)
    values(p_id,p_phone,p_start,p_browser);
    return true;
end $$;

create function public.oneacc_claim_phone_challenge(p_start text,p_tg bigint)
returns boolean language plpgsql security invoker set search_path='' as $$
declare cid uuid;
begin
    if p_tg is null or p_tg<=0 then return false; end if;
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('oneacc-tg:'||p_tg::text,0));
    select id into cid from public.oneacc_phone_challenges
    where start_hash=p_start and expires_at>now() and canceled_at is null and verified_at is null
      and (telegram_user_id is null or telegram_user_id=p_tg) for update;
    if not found then return false; end if;
    -- Do not let an older retry supersede a newer active challenge.
    if exists(select 1 from public.oneacc_phone_challenges other
        join public.oneacc_phone_challenges current on current.id=cid
        where other.telegram_user_id=p_tg and other.id<>cid and other.created_at>current.created_at
        and other.expires_at>now() and other.canceled_at is null and other.verified_at is null) then return false; end if;
    update public.oneacc_phone_challenges set canceled_at=now(),code_hash=null
    where telegram_user_id=p_tg and id<>cid and canceled_at is null and verified_at is null;
    update public.oneacc_phone_challenges set telegram_user_id=p_tg where id=cid;
    return true;
end $$;

create function public.oneacc_issue_phone_code(p_id uuid,p_tg bigint,p_phone text,p_hash text)
returns boolean language plpgsql security invoker set search_path='' as $$
begin
    update public.oneacc_phone_challenges
    set code_hash=p_hash,sent_at=now(),code_expires_at=least(expires_at,now()+interval '5 minutes'),sends=sends+1
    where id=p_id and telegram_user_id=p_tg and phone_e164=p_phone
      and expires_at>now() and canceled_at is null and verified_at is null and attempts<5 and sends<3
      and (sent_at is null or sent_at<=now()-interval '60 seconds');
    return found;
end $$;

create function public.oneacc_verify_phone_code(p_id uuid,p_browser text,p_hash text)
returns boolean language plpgsql security invoker set search_path='' as $$
declare c public.oneacc_phone_challenges%rowtype;
begin
    select * into c from public.oneacc_phone_challenges where id=p_id and browser_hash=p_browser
      and expires_at>now() and code_expires_at>now() and canceled_at is null
      and verified_at is null and consumed_at is null and attempts<5 and code_hash is not null for update;
    if not found then return false; end if;
    if c.code_hash<>p_hash then
        update public.oneacc_phone_challenges set attempts=attempts+1 where id=c.id;
        return false;
    end if;
    update public.oneacc_phone_challenges set verified_at=now(),code_hash=null where id=c.id;
    return true;
end $$;

revoke all on function public.oneacc_begin_phone_challenge(uuid,text,text,text) from public,anon,authenticated;
revoke all on function public.oneacc_claim_phone_challenge(text,bigint) from public,anon,authenticated;
revoke all on function public.oneacc_issue_phone_code(uuid,bigint,text,text) from public,anon,authenticated;
revoke all on function public.oneacc_verify_phone_code(uuid,text,text) from public,anon,authenticated;
grant execute on function public.oneacc_begin_phone_challenge(uuid,text,text,text) to service_role;
grant execute on function public.oneacc_claim_phone_challenge(text,bigint) to service_role;
grant execute on function public.oneacc_issue_phone_code(uuid,bigint,text,text) to service_role;
grant execute on function public.oneacc_verify_phone_code(uuid,text,text) to service_role;
commit;
