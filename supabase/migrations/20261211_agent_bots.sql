-- Agent Bot：公司員工在網頁送出任務，由公司自己電腦上的 Runner 用已登入的 claude／gemini CLI（月租額度）執行後回報。
-- 只有 companies.enabled_modules 含 'bots' 的公司可用。token 與配對碼只存 SHA-256 雜湊。
create table if not exists agent_bot_runners (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references companies(id) on delete cascade,
  created_by uuid not null,
  name text not null default '',
  engines text[] not null default '{}',
  token_hash text unique,
  pair_code_hash text,
  pair_expires_at timestamptz,
  paired_at timestamptz,
  last_seen_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists agent_bot_runners_company_idx on agent_bot_runners(company_id);
alter table agent_bot_runners enable row level security;
create policy agent_bot_runners_admin on agent_bot_runners for all using (is_admin());

create table if not exists agent_bot_tasks (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references companies(id) on delete cascade,
  user_id uuid not null,
  runner_id uuid references agent_bot_runners(id) on delete set null,
  engine text not null check (engine in ('claude','gemini')),
  prompt text not null,
  status text not null default 'queued' check (status in ('queued','running','done','failed','cancelled')),
  result text,
  error text,
  attempts integer not null default 0,
  claimed_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists agent_bot_tasks_queue_idx on agent_bot_tasks(company_id, status, created_at);
create index if not exists agent_bot_tasks_user_idx on agent_bot_tasks(user_id, created_at desc);
alter table agent_bot_tasks enable row level security;
create policy agent_bot_tasks_admin on agent_bot_tasks for all using (is_admin());
