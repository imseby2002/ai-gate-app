-- 自動化 session 重用：存登入後的瀏覽器 cookie（storageState），供 GitHub Actions 下次重用，失效才重登。
create table if not exists automation_sessions (
  key           text primary key,
  storage_state jsonb not null,
  updated_at    timestamptz not null default now()
);
-- 僅 service role（Actions 用）可存取；啟用 RLS 且不建任何 policy → 一般使用者一律擋掉。
alter table automation_sessions enable row level security;
comment on table automation_sessions is 'GitHub Actions 自動化登入 session（cookie）重用，service role 專用';
