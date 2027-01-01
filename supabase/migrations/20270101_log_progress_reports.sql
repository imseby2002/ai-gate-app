-- 研發／行銷日誌：員工工作進度分析報告（AI 彙整各員工一段期間的日誌，標出完成事項與重複內容）
create table if not exists public.log_progress_reports (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null,
  scope text not null check (scope in ('rd','marketing')),
  period_from date not null,
  period_to date not null,
  lang text not null default 'zh-TW',
  result jsonb not null default '{}'::jsonb,
  created_by uuid,
  created_by_name text,
  created_at timestamptz not null default now()
);
create index if not exists log_progress_reports_owner_idx on public.log_progress_reports (owner_id, scope, created_at desc);
alter table public.log_progress_reports enable row level security;
-- 只由伺服器端（service role）讀寫，不開放前端直連
