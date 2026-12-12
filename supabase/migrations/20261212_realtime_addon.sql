-- 即時同步（Channex 等第三方）add-on 計費
-- 全檔通用：$15/月 或 $150/年，一次性付款（v1，到期前需自行再次購買延續）。
-- 付款成功後於 booking_subscriptions 設 realtime_sync_active=true 並記到期日 realtime_period_end；
-- ical-sync / email-sync 依「啟用且未過期」判斷是否停用，過期自動恢復 iCal／Email 來源。

alter table public.booking_subscriptions
  add column if not exists realtime_period_end timestamptz;

create table if not exists public.realtime_addon_purchases (
  id                 uuid primary key default gen_random_uuid(),
  user_id            uuid not null references auth.users(id) on delete cascade,
  trade_no           text not null unique,
  billing_cycle      text not null,            -- monthly | yearly
  twd_amount         integer not null,
  includes_activation boolean not null default false,  -- 免費版首購收一次性啟用費
  status             text not null default 'pending',  -- pending | paid
  created_at         timestamptz not null default now(),
  paid_at            timestamptz
);

alter table public.realtime_addon_purchases enable row level security;

drop policy if exists realtime_addon_own_select on public.realtime_addon_purchases;
create policy realtime_addon_own_select on public.realtime_addon_purchases
  for select using (auth.uid() = user_id);

drop policy if exists realtime_addon_own_insert on public.realtime_addon_purchases;
create policy realtime_addon_own_insert on public.realtime_addon_purchases
  for insert with check (auth.uid() = user_id);
