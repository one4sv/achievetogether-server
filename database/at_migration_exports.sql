-- Temporary owner-only account migration archive. No browser table access.
create table public.at_migration_exports (
 owner_id uuid primary key references public.users(id) on delete cascade,
 created_at timestamptz not null default clock_timestamp(),
 expires_at timestamptz not null,
 payload jsonb not null check(jsonb_typeof(payload)='object'),
 check(expires_at>created_at)
);
alter table public.at_migration_exports enable row level security;
alter table public.at_migration_exports force row level security;
revoke all on public.at_migration_exports from public,anon,authenticated,service_role;
grant select on public.at_migration_exports to service_role;
