-- 民宿組合方案升級訂單：一次購買同時開通「客服」與「訂房」兩邊權限。
-- ecpay-return 依 trade_no 找到這筆，付款成功後同時 upsert cs_subscriptions 與 booking_subscriptions。
-- v1 僅支援一次性付款（非自動續訂）。
create table if not exists public.bundle_plan_purchases (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references public.profiles(id) on delete cascade,
  trade_no      text not null unique,
  bundle        text not null,           -- standard | flagship
  cs_plan       text not null,           -- 對應開通的客服方案：core | pro | max
  booking_plan  text not null,           -- 對應開通的訂房方案：core | pro | enterprise
  billing_cycle text not null,           -- monthly | yearly
  twd_amount    numeric not null,
  status        text not null default 'pending', -- pending | paid
  created_at    timestamptz not null default now(),
  paid_at       timestamptz
);

alter table public.bundle_plan_purchases enable row level security;

drop policy if exists "own bundle_plan_purchases" on public.bundle_plan_purchases;
create policy "own bundle_plan_purchases" on public.bundle_plan_purchases
  for select
  using (auth.uid() = user_id);

drop policy if exists "insert own bundle_plan_purchases" on public.bundle_plan_purchases;
create policy "insert own bundle_plan_purchases" on public.bundle_plan_purchases
  for insert
  with check (auth.uid() = user_id);
