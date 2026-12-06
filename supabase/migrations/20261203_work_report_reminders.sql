-- =============================================
-- 工作回報未完成提醒：員工綁定 LINE／Zalo／Telegram／WhatsApp，排程推送未完成工作
-- 存取一律經 API（service_role）；RLS 只開 owner／admin
-- =============================================

-- 員工在各通訊平台的收件 id（員工傳綁定碼給公司官方帳號後寫入）
create table if not exists public.hr_employee_channels (
  id           uuid primary key default gen_random_uuid(),
  owner_id     uuid not null references public.profiles(id) on delete cascade,
  employee_id  uuid not null references public.hr_employees(id) on delete cascade,
  channel      text not null check (channel in ('line', 'zalo', 'telegram', 'whatsapp')),
  platform     text not null,            -- 收訊 webhook 的平台代號（line／line-oa／whatsapp-personal…），推播時沿用
  recipient_id text not null,
  display_name text not null default '',
  created_at   timestamptz not null default now(),
  unique (employee_id, channel),
  unique (owner_id, platform, recipient_id)
);

-- 綁定碼（6 碼，30 分鐘有效）
create table if not exists public.hr_channel_bind_codes (
  code        text primary key,
  owner_id    uuid not null references public.profiles(id) on delete cascade,
  employee_id uuid not null references public.hr_employees(id) on delete cascade,
  expires_at  timestamptz not null
);
create index if not exists idx_hcbc_employee on public.hr_channel_bind_codes(employee_id);

-- 提醒設定（每公司一筆）：remind_hours＝當地整點（0–23）
create table if not exists public.work_report_settings (
  owner_id      uuid primary key references public.profiles(id) on delete cascade,
  remind_enabled boolean not null default true,
  remind_hours  int[] not null default '{17}',
  updated_at    timestamptz not null default now()
);

-- 已發送紀錄（同員工同日同時段只發一次）
create table if not exists public.work_report_reminder_log (
  owner_id    uuid not null references public.profiles(id) on delete cascade,
  employee_id uuid not null references public.hr_employees(id) on delete cascade,
  sent_on     date not null,
  hour        int  not null,
  created_at  timestamptz not null default now(),
  primary key (employee_id, sent_on, hour)
);

alter table public.hr_employee_channels enable row level security;
alter table public.hr_channel_bind_codes enable row level security;
alter table public.work_report_settings enable row level security;
alter table public.work_report_reminder_log enable row level security;

drop policy if exists "hec_owner" on public.hr_employee_channels;
create policy "hec_owner" on public.hr_employee_channels for all using (owner_id = auth.uid()) with check (owner_id = auth.uid());
drop policy if exists "hec_admin" on public.hr_employee_channels;
create policy "hec_admin" on public.hr_employee_channels for all using (public.is_admin());

drop policy if exists "wrset_owner" on public.work_report_settings;
create policy "wrset_owner" on public.work_report_settings for all using (owner_id = auth.uid()) with check (owner_id = auth.uid());
drop policy if exists "wrset_admin" on public.work_report_settings;
create policy "wrset_admin" on public.work_report_settings for all using (public.is_admin());
-- hr_channel_bind_codes／work_report_reminder_log：僅 service_role
