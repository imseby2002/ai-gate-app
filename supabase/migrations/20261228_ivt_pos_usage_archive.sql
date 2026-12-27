-- IVT：POS 銷售耗用（gi_type 7）改存每日彙總；完整逐筆每天存到 Google Drive（ivt_archive_files 記錄檔案）
-- ivt_stock_lines 只存 POS 耗用以外的逐筆明細，保留 60 天

create table if not exists public.ivt_pos_usage_daily (
  owner_id uuid not null references public.profiles(id) on delete cascade,
  move_date date not null,
  warehouse_uid text not null,
  warehouse_name text,
  item_key text not null,                -- item_uid，沒有時用 item_id
  item_uid text,
  item_id text,
  item_name text,
  item_class_name text,
  unit_name text,
  main_unit_name text,
  line_count int not null default 0,
  quantity numeric not null default 0,
  main_unit_qty numeric not null default 0,
  amount numeric not null default 0,
  amount_cost numeric not null default 0,
  primary key (owner_id, move_date, warehouse_uid, item_key)
);
create index if not exists idx_ivt_pos_usage_item on public.ivt_pos_usage_daily(owner_id, item_id, move_date);

-- 分批累加（同一天第 0 批前會先清掉）
create or replace function public.ivt_pos_usage_add(p_rows jsonb) returns void
language sql as $$
  insert into public.ivt_pos_usage_daily as t (
    owner_id, move_date, warehouse_uid, warehouse_name, item_key, item_uid, item_id, item_name, item_class_name,
    unit_name, main_unit_name, line_count, quantity, main_unit_qty, amount, amount_cost)
  select owner_id, move_date, warehouse_uid, warehouse_name, item_key, item_uid, item_id, item_name, item_class_name,
    unit_name, main_unit_name, line_count, quantity, main_unit_qty, amount, amount_cost
  from jsonb_to_recordset(p_rows) as x(
    owner_id uuid, move_date date, warehouse_uid text, warehouse_name text, item_key text, item_uid text, item_id text,
    item_name text, item_class_name text, unit_name text, main_unit_name text, line_count int, quantity numeric,
    main_unit_qty numeric, amount numeric, amount_cost numeric)
  on conflict (owner_id, move_date, warehouse_uid, item_key) do update set
    line_count = t.line_count + excluded.line_count,
    quantity = t.quantity + excluded.quantity,
    main_unit_qty = t.main_unit_qty + excluded.main_unit_qty,
    amount = t.amount + excluded.amount,
    amount_cost = t.amount_cost + excluded.amount_cost,
    warehouse_name = coalesce(excluded.warehouse_name, t.warehouse_name),
    item_name = coalesce(excluded.item_name, t.item_name);
$$;
revoke all on function public.ivt_pos_usage_add(jsonb) from public, anon, authenticated;
grant execute on function public.ivt_pos_usage_add(jsonb) to service_role;

create table if not exists public.ivt_archive_files (
  owner_id uuid not null references public.profiles(id) on delete cascade,
  sync_date date not null,
  direction text not null check (direction in ('out', 'in')),
  idx int not null,
  total int not null,
  drive_file_id text not null,
  name text not null,
  rows int not null default 0,
  bytes int not null default 0,
  uploaded_at timestamptz not null default now(),
  primary key (owner_id, sync_date, direction, idx)
);

alter table public.ivt_pos_usage_daily enable row level security;
alter table public.ivt_archive_files enable row level security;
