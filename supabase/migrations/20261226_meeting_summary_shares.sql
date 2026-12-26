-- 會議 AI 整理分享連結（免登入可看整理，不含逐字稿）；只存 token 雜湊
create table if not exists public.meeting_summary_shares (
  id uuid primary key default gen_random_uuid(),
  meeting_id uuid not null references public.meetings(id) on delete cascade,
  lang text not null default 'zh-TW',
  token_hash text not null unique,
  created_by uuid,
  created_at timestamptz not null default now(),
  expires_at timestamptz,
  revoked_at timestamptz,
  views integer not null default 0,
  last_viewed_at timestamptz
);
create index if not exists meeting_summary_shares_meeting_idx on public.meeting_summary_shares(meeting_id);
alter table public.meeting_summary_shares enable row level security;
