-- 只抓名單模式：Outscraper 非同步查詢任務與每個查詢的接續位置（下次從沒抓過的地方繼續）
create table if not exists public.lead_jobs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  status text not null default 'running',          -- running | processing | done | failed
  params jsonb not null default '{}',              -- keywords、location、count、language
  requests jsonb not null default '[]',            -- [{queryKey, query, skip, limit, requestId, resultsUrl, state, found}]
  added integer not null default 0,
  duplicated integer not null default 0,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists lead_jobs_user_idx on public.lead_jobs(user_id, created_at desc);
alter table public.lead_jobs enable row level security;
drop policy if exists "own lead_jobs" on public.lead_jobs;
create policy "own lead_jobs" on public.lead_jobs for select using (auth.uid() = user_id);

create table if not exists public.lead_search_cursors (
  user_id uuid not null references public.profiles(id) on delete cascade,
  query_key text not null,
  next_skip integer not null default 0,
  total_found integer not null default 0,
  updated_at timestamptz not null default now(),
  primary key (user_id, query_key)
);
alter table public.lead_search_cursors enable row level security;
drop policy if exists "own lead_search_cursors" on public.lead_search_cursors;
create policy "own lead_search_cursors" on public.lead_search_cursors for select using (auth.uid() = user_id);
