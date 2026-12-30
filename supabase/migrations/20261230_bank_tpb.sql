-- TPBank Biz（企業網銀）交易明細與繳費紀錄：由 FABI 連接器在使用者已登入的網銀分頁內唯讀查詢後送入
create table if not exists public.bank_tpb_txns (
  id bigint generated always as identity primary key,
  owner_id uuid not null references public.profiles(id) on delete cascade,
  account_no text not null,
  entry_no text not null,                -- 網銀流水號（entryNo），同帳號唯一
  txn_at timestamptz,                    -- transactionDate（越南時間）
  value_date date,                       -- valueDate 入帳日
  debit numeric not null default 0,      -- 支出
  credit numeric not null default 0,     -- 收入
  balance numeric,
  description text,
  transaction_code text,
  counter_account text,
  counter_owner text,
  counter_bank text,
  xref text,
  history_type text,
  extra jsonb,
  imported_at timestamptz not null default now(),
  unique (owner_id, account_no, entry_no)
);
create index if not exists idx_bank_tpb_txns_day on public.bank_tpb_txns(owner_id, value_date);

create table if not exists public.bank_tpb_bills (
  id bigint generated always as identity primary key,
  owner_id uuid not null references public.profiles(id) on delete cascade,
  request_id text not null,
  account_no text,
  transaction_code text,
  request_type text,
  amount numeric not null default 0,
  currency text,
  status text,
  creditor_name text,                    -- 收款單位代號（例：CNSO2HANOI）
  customer_code text,                    -- 客戶編號（udf3）
  category_id text,                      -- 帳單類別（udf4）
  maker text,
  checkers text[],
  make_time timestamptz,
  approval_time timestamptz,
  extra jsonb,
  imported_at timestamptz not null default now(),
  unique (owner_id, request_id)
);
create index if not exists idx_bank_tpb_bills_time on public.bank_tpb_bills(owner_id, make_time);

create table if not exists public.bank_tpb_sync (
  owner_id uuid not null references public.profiles(id) on delete cascade,
  account_no text not null,
  synced_from date,
  synced_to date,
  last_sync_at timestamptz,
  last_summary jsonb,
  primary key (owner_id, account_no)
);

alter table public.bank_tpb_txns enable row level security;
alter table public.bank_tpb_bills enable row level security;
alter table public.bank_tpb_sync enable row level security;
