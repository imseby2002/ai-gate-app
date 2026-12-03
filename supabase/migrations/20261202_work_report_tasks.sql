-- =============================================
-- 工作回報：員工固定工作（每日／每週／每月），員工於員工專區勾選完成並上傳照片
-- 指派對象：全體員工／指定門市／指定員工；每人各自完成或一人完成即可
-- 存取一律經 API（service_role）；RLS 只開 owner／admin
-- =============================================

create table if not exists public.work_report_tasks (
  id            uuid primary key default gen_random_uuid(),
  owner_id      uuid not null references public.profiles(id) on delete cascade,
  scope         text not null default 'all' check (scope in ('all', 'store', 'employees')),
  store         text,                                     -- scope=store
  employee_ids  uuid[] not null default '{}',             -- scope=employees
  shared        boolean not null default false,           -- true＝對象中一人完成即可
  title         text not null,
  description   text not null default '',
  frequency     text not null default 'daily' check (frequency in ('daily', 'weekly', 'monthly')),
  weekday       int  check (weekday between 0 and 6),   -- 每週：期限星期（0=日）
  month_day     int  check (month_day between 1 and 31), -- 每月：期限日（超過當月天數＝月底）
  require_photo boolean not null default true,
  min_photos    int  not null default 1 check (min_photos between 0 and 5),
  sort          int  not null default 0,
  active        boolean not null default true,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index if not exists idx_wrt_owner on public.work_report_tasks(owner_id, active);

-- 每人每項工作每個週期一筆（每日＝當天；每週＝週一；每月＝當月 1 日）
create table if not exists public.work_report_submissions (
  id            uuid primary key default gen_random_uuid(),
  owner_id      uuid not null references public.profiles(id) on delete cascade,
  task_id       uuid not null references public.work_report_tasks(id) on delete cascade,
  period_start  date not null,
  employee_id   uuid not null references public.hr_employees(id) on delete cascade,
  employee_name text not null default '',
  store         text not null default '',
  note          text not null default '',
  photos        text[] not null default '{}',             -- storage path（bucket work-report-photos）
  status        text not null default 'submitted' check (status in ('submitted', 'approved', 'rejected')),
  review_note   text not null default '',
  reviewed_at   timestamptz,
  created_at    timestamptz not null default now(),
  unique (task_id, period_start, employee_id)
);
create index if not exists idx_wrs_period on public.work_report_submissions(owner_id, period_start);

alter table public.work_report_tasks enable row level security;
alter table public.work_report_submissions enable row level security;

drop policy if exists "wrt_owner" on public.work_report_tasks;
create policy "wrt_owner" on public.work_report_tasks for all using (owner_id = auth.uid()) with check (owner_id = auth.uid());
drop policy if exists "wrt_admin" on public.work_report_tasks;
create policy "wrt_admin" on public.work_report_tasks for all using (public.is_admin());

drop policy if exists "wrs_owner" on public.work_report_submissions;
create policy "wrs_owner" on public.work_report_submissions for all using (owner_id = auth.uid()) with check (owner_id = auth.uid());
drop policy if exists "wrs_admin" on public.work_report_submissions;
create policy "wrs_admin" on public.work_report_submissions for all using (public.is_admin());

-- 照片：私有桶，僅 service_role 讀寫（API 產生簽名網址）
insert into storage.buckets (id, name, public)
values ('work-report-photos', 'work-report-photos', false)
on conflict (id) do nothing;
