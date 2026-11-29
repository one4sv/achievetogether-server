alter table public.message_files add column if not exists kind text not null default 'file' check (kind in ('file','voice','video_note'));
alter table public.message_files add column if not exists duration_ms integer check (duration_ms is null or duration_ms between 300 and 600000);
alter table public.message_files add column if not exists waveform jsonb check (waveform is null or (jsonb_typeof(waveform) = 'array' and jsonb_array_length(waveform) <= 48));
create table if not exists public.voice_listened (
 message_id bigint not null references public.messages(id) on delete cascade,
 user_id uuid not null references public.users(id) on delete cascade,
 listened_at timestamptz not null default now(),
 primary key (message_id,user_id)
);
alter table public.voice_listened enable row level security;
revoke all on public.voice_listened from public, anon, authenticated;
grant select,insert,update,delete on public.voice_listened to service_role;
create index if not exists voice_listened_user_idx on public.voice_listened(user_id);
notify pgrst, 'reload schema';