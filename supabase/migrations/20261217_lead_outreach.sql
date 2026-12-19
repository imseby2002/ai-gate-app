-- 社群開發每日目標清單：每天從名單主檔挑出有 LINE／FB／IG 連結的店家，由使用者自己開啟、加好友、傳訊，這裡只記錄進度
create table if not exists public.lead_outreach (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  org_id uuid not null references public.prospect_orgs(id) on delete cascade,
  channel text not null,                           -- line | facebook | instagram
  url text not null,
  status text not null default 'todo',             -- todo | opened | added | accepted | messaged | replied | skipped
  picked_on date not null default current_date,
  message text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, org_id)
);
create index if not exists lead_outreach_user_day_idx on public.lead_outreach(user_id, picked_on desc);
alter table public.lead_outreach enable row level security;
drop policy if exists "own lead_outreach" on public.lead_outreach;
create policy "own lead_outreach" on public.lead_outreach for select using (auth.uid() = user_id);
