-- 整合：目標性工作（work_docs）可指派給公司員工（hr_employees），
-- 讓員工專區「我的工作」、未完成提醒、逾期通知主管、主管每日報表一起涵蓋。
alter table public.work_docs add column if not exists hr_owner_id uuid references public.profiles(id) on delete set null;
alter table public.work_docs add column if not exists employee_ids uuid[] not null default '{}';
alter table public.work_docs add column if not exists done_by_employee uuid;
alter table public.work_docs add column if not exists done_at timestamptz;
create index if not exists work_docs_hr_owner_idx on public.work_docs (hr_owner_id) where hr_owner_id is not null;
create index if not exists work_docs_employee_ids_idx on public.work_docs using gin (employee_ids);
