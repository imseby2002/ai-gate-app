-- FABI（iPOS）每日付款方式彙總（B07 sale-summary/payment-methods）：由 FABI 連接器每天送入
-- store_uid = '' 表示全品牌合計；其餘為各門市
create table if not exists public.pos_daily_payments (
  owner_id uuid not null references public.profiles(id) on delete cascade,
  source text not null default 'fabi',
  sales_date date not null,
  store_uid text not null default '',
  store_code text,
  payment_method_id text not null,
  payment_method_name text,
  total_bill int not null default 0,
  total_count int not null default 0,
  total_amount numeric not null default 0,
  payment_fee_amount numeric not null default 0,
  imported_at timestamptz not null default now(),
  primary key (owner_id, source, sales_date, store_uid, payment_method_id)
);
create index if not exists idx_pos_daily_payments_day on public.pos_daily_payments(owner_id, sales_date);
alter table public.pos_daily_payments enable row level security;
