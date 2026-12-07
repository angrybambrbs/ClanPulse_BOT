-- Настройки Discord-бота: на клан и на пользователя.
create table if not exists public.clan_bot_settings (
  clan_id uuid primary key references public.clans(id) on delete cascade,
  mentions text not null default 'everyone' check (mentions in ('everyone','role','none')),
  mention_role_id text,
  reminders text not null default 'both' check (reminders in ('off','30m','1d','both')),
  timezone text not null default 'msk' check (timezone in ('msk','cet','est','gmt8','kst')),
  match_mode text check (match_mode in ('Потасовка','Турнир')),
  match_stage integer check (match_stage between 1 and 3),
  updated_at timestamptz not null default now()
);
alter table public.clan_bot_settings enable row level security;
drop policy if exists "cbs_read" on public.clan_bot_settings;
create policy "cbs_read" on public.clan_bot_settings for select to authenticated
  using (clan_id in (select clan_id from public.clan_members where user_id = auth.uid()));
drop policy if exists "cbs_write" on public.clan_bot_settings;
create policy "cbs_write" on public.clan_bot_settings for all to authenticated
  using (public.can_edit_clan(clan_id)) with check (public.can_edit_clan(clan_id));

create table if not exists public.user_bot_settings (
  user_id uuid primary key references auth.users(id) on delete cascade,
  dm_digest boolean not null default false,
  quiet_hours text,
  lang text not null default 'ru' check (lang in ('ru','en')),
  updated_at timestamptz not null default now()
);
alter table public.user_bot_settings enable row level security;
drop policy if exists "ubs_read" on public.user_bot_settings;
create policy "ubs_read" on public.user_bot_settings for select to authenticated using (user_id = auth.uid());
drop policy if exists "ubs_write" on public.user_bot_settings;
create policy "ubs_write" on public.user_bot_settings for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
