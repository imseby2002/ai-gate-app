-- 帳號登入裝置數量限制：記錄每個帳號已登入過的裝置
create table public.user_devices (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  device_id text not null,
  label text,
  last_seen_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  unique (user_id, device_id)
);

comment on table public.user_devices is '帳號登入裝置清單，用於限制同帳號可同時登入的裝置數量';

create index user_devices_user_id_idx on public.user_devices(user_id);

alter table public.user_devices enable row level security;

create policy user_devices_select_own on public.user_devices
  for select using (auth.uid() = user_id);

create policy user_devices_insert_own on public.user_devices
  for insert with check (auth.uid() = user_id);

create policy user_devices_update_own on public.user_devices
  for update using (auth.uid() = user_id);

create policy user_devices_delete_own on public.user_devices
  for delete using (auth.uid() = user_id);
