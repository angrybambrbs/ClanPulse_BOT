-- Discord-голосование по турнирам: реакции ✅/❌ на пост бота.
-- Пишется только ботом через service_role; RLS включён, политик для anon/authenticated нет.
create table if not exists public.event_discord_rsvps (
  event_id uuid not null references public.clan_events(id) on delete cascade,
  discord_id text not null,
  answer text not null check (answer in ('yes','no')),
  display_name text,
  updated_at timestamptz not null default now(),
  primary key (event_id, discord_id)
);
alter table public.event_discord_rsvps enable row level security;
comment on table public.event_discord_rsvps is 'Discord-реакции на анонсы турниров: ✅=yes, ❌=no. Пишет бот через service_role.';
