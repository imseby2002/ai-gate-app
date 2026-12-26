-- IVT（iPOS 進銷存）出入庫逐筆明細：由 FABI 連接器（瀏覽器擴充套件）每天自動送入
-- direction：out = 出庫（stock-out-details，gi_type 1~9），in = 入庫（stock-in-details，gr_type 1~10）
create table if not exists public.ivt_stock_lines (
  id bigint generated always as identity primary key,
  owner_id uuid not null references public.profiles(id) on delete cascade,
  direction text not null check (direction in ('out', 'in')),
  move_date date not null,               -- 越南日期（00:00–23:59）
  line_id text,                          -- IVT 明細 id
  doc_uid text,                          -- gi_uid / gr_uid
  doc_id text,                           -- 單號 gi_id / gr_id
  doc_type int,                          -- gi_type / gr_type
  doc_status text,
  export_type text,
  doc_time timestamptz,                  -- good_issue_date / good_receipt_date
  from_warehouse_uid text,
  from_warehouse_id text,
  from_warehouse_name text,
  to_warehouse_uid text,
  to_warehouse_id text,
  to_warehouse_name text,
  customer_uid text,
  supplier_uid text,
  item_uid text,
  item_id text,
  item_name text,
  item_class_id text,
  item_class_name text,
  unit_name text,
  main_unit_name text,
  quantity numeric not null default 0,
  main_unit_qty numeric not null default 0,
  price numeric not null default 0,
  main_unit_price numeric not null default 0,
  amount numeric not null default 0,
  vat numeric not null default 0,
  amount_vat numeric not null default 0,
  discount_amount numeric not null default 0,
  sub_total numeric not null default 0,
  price_cost numeric not null default 0,
  amount_cost numeric not null default 0,
  doc_note text,
  item_note text,
  reason_name text,
  ref_doc_id text,                       -- referer_info[0].financial_paper_id
  extra jsonb,                           -- 其餘欄位原樣保留
  imported_at timestamptz not null default now()
);
create index if not exists idx_ivt_stock_lines_day on public.ivt_stock_lines(owner_id, move_date, direction);
create index if not exists idx_ivt_stock_lines_item on public.ivt_stock_lines(owner_id, item_id, move_date);
create index if not exists idx_ivt_stock_lines_wh_out on public.ivt_stock_lines(owner_id, from_warehouse_uid, move_date);
create index if not exists idx_ivt_stock_lines_wh_in on public.ivt_stock_lines(owner_id, to_warehouse_uid, move_date);

-- 每天每個方向是否已完整匯入
create table if not exists public.ivt_sync_days (
  owner_id uuid not null references public.profiles(id) on delete cascade,
  sync_date date not null,
  direction text not null check (direction in ('out', 'in')),
  rows int not null default 0,
  expected int,
  completed_at timestamptz not null default now(),
  primary key (owner_id, sync_date, direction)
);

alter table public.ivt_stock_lines enable row level security;
alter table public.ivt_sync_days enable row level security;
