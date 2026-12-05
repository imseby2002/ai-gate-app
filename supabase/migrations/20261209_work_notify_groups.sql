-- =============================================
-- 工作通知：副本給直屬主管（門市主管 managed_stores）＋ 選用的主管群組
-- 群組綁定：Office 產生 GR 綁定碼，把公司官方帳號拉進 LINE／Telegram 群組後在群組傳碼
-- =============================================

create table if not exists public.hr_notify_groups (
  id           uuid primary key default gen_random_uuid(),
  owner_id     uuid not null references public.profiles(id) on delete cascade,
  store        text,                      -- 只收這個門市的通知；null＝全部門市
  channel      text not null check (channel in ('line', 'zalo', 'telegram', 'whatsapp')),
  platform     text not null,
  recipient_id text not null,
  display_name text not null default '',
  created_at   timestamptz not null default now(),
  unique (owner_id, platform, recipient_id)
);

create table if not exists public.hr_group_bind_codes (
  code       text primary key,
  owner_id   uuid not null references public.profiles(id) on delete cascade,
  store      text,
  expires_at timestamptz not null
);

alter table public.work_report_settings
  add column if not exists remind_managers boolean not null default true,
  add column if not exists remind_groups   boolean not null default true;

alter table public.hr_notify_groups enable row level security;
alter table public.hr_group_bind_codes enable row level security;

drop policy if exists "hng_owner" on public.hr_notify_groups;
create policy "hng_owner" on public.hr_notify_groups for all using (owner_id = auth.uid()) with check (owner_id = auth.uid());
drop policy if exists "hng_admin" on public.hr_notify_groups;
create policy "hng_admin" on public.hr_notify_groups for all using (public.is_admin());
-- hr_group_bind_codes：僅 service_role

-- 主管副本／群組彙整：同公司同日同時段只發一次（僅 service_role）
create table if not exists public.work_report_digest_log (
  owner_id   uuid not null references public.profiles(id) on delete cascade,
  kind       text not null,             -- mgr／group
  sent_on    date not null,
  hour       int  not null,
  created_at timestamptz not null default now(),
  primary key (owner_id, kind, sent_on, hour)
);
alter table public.work_report_digest_log enable row level security;
