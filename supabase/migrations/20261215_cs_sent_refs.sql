-- 我方送出訊息（AI／真人）在原平台的 id 與 LINE quoteToken：收件匣「引用我方說過的話」用
create table if not exists public.cs_sent_refs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  platform text not null,
  from_id text not null,
  text text not null,
  platform_msg_id text,
  quote_token text,
  created_at timestamptz not null default now()
);
create index if not exists cs_sent_refs_lookup on public.cs_sent_refs (user_id, platform, from_id, created_at desc);
alter table public.cs_sent_refs enable row level security;
