-- 行銷 Email 寄送紀錄與追蹤（Resend webhook 回寫送達／開信／點擊／退信）
create table if not exists public.email_sends (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  resend_id text unique,
  email text not null,
  name text,
  grp text,
  subject text,
  status text not null default 'sent'
    check (status in ('sent','delivered','opened','clicked','bounced','complained','failed','delayed','suppressed')),
  error text,
  open_count int not null default 0,
  click_count int not null default 0,
  last_link text,
  delivered_at timestamptz,
  opened_at timestamptz,
  clicked_at timestamptz,
  bounced_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists email_sends_user_created on public.email_sends (user_id, created_at desc);

alter table public.email_sends enable row level security;
drop policy if exists email_sends_select_own on public.email_sends;
create policy email_sends_select_own on public.email_sends for select using (auth.uid() = user_id);
