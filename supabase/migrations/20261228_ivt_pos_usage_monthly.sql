-- IVT POS 銷售耗用：每日彙總只留最近 60 天，更早的併成每月彙總（每月 × 倉庫 × 品項），永久保留
create table if not exists public.ivt_pos_usage_monthly (
  owner_id uuid not null references public.profiles(id) on delete cascade,
  month date not null,                   -- 該月 1 日
  warehouse_uid text not null,
  warehouse_name text,
  item_key text not null,
  item_uid text,
  item_id text,
  item_name text,
  item_class_name text,
  unit_name text,
  main_unit_name text,
  line_count bigint not null default 0,
  quantity numeric not null default 0,
  main_unit_qty numeric not null default 0,
  amount numeric not null default 0,
  amount_cost numeric not null default 0,
  primary key (owner_id, month, warehouse_uid, item_key)
);
create index if not exists idx_ivt_pos_usage_monthly_item on public.ivt_pos_usage_monthly(owner_id, item_id, month);

-- 已併入每月彙總的日期（重抓這些日期時不再重複累加）
create table if not exists public.ivt_pos_rolled_days (
  owner_id uuid not null references public.profiles(id) on delete cascade,
  move_date date not null,
  rolled_at timestamptz not null default now(),
  primary key (owner_id, move_date)
);

-- 把 p_cutoff 之前、出庫已完整匯入（ivt_sync_days 有 out 紀錄）且尚未併過的日期，併入每月彙總並刪掉每日彙總
create or replace function public.ivt_pos_usage_rollup(p_owner uuid, p_cutoff date) returns int
language plpgsql as $$
declare
  v_days date[];
begin
  select coalesce(array_agg(distinct d.move_date), '{}') into v_days
  from public.ivt_pos_usage_daily d
  join public.ivt_sync_days s on s.owner_id = d.owner_id and s.sync_date = d.move_date and s.direction = 'out'
  where d.owner_id = p_owner and d.move_date < p_cutoff
    and not exists (select 1 from public.ivt_pos_rolled_days r where r.owner_id = p_owner and r.move_date = d.move_date);

  if array_length(v_days, 1) is not null then
    insert into public.ivt_pos_usage_monthly as t (
      owner_id, month, warehouse_uid, warehouse_name, item_key, item_uid, item_id, item_name, item_class_name,
      unit_name, main_unit_name, line_count, quantity, main_unit_qty, amount, amount_cost)
    select owner_id, date_trunc('month', move_date)::date, warehouse_uid, max(warehouse_name), item_key, max(item_uid), max(item_id),
      max(item_name), max(item_class_name), max(unit_name), max(main_unit_name),
      sum(line_count), sum(quantity), sum(main_unit_qty), sum(amount), sum(amount_cost)
    from public.ivt_pos_usage_daily
    where owner_id = p_owner and move_date = any(v_days)
    group by owner_id, date_trunc('month', move_date)::date, warehouse_uid, item_key
    on conflict (owner_id, month, warehouse_uid, item_key) do update set
      line_count = t.line_count + excluded.line_count,
      quantity = t.quantity + excluded.quantity,
      main_unit_qty = t.main_unit_qty + excluded.main_unit_qty,
      amount = t.amount + excluded.amount,
      amount_cost = t.amount_cost + excluded.amount_cost,
      warehouse_name = coalesce(excluded.warehouse_name, t.warehouse_name),
      item_name = coalesce(excluded.item_name, t.item_name);

    insert into public.ivt_pos_rolled_days (owner_id, move_date)
    select p_owner, unnest(v_days) on conflict do nothing;
  end if;

  delete from public.ivt_pos_usage_daily d
  where d.owner_id = p_owner and d.move_date < p_cutoff
    and exists (select 1 from public.ivt_pos_rolled_days r where r.owner_id = p_owner and r.move_date = d.move_date);

  return coalesce(array_length(v_days, 1), 0);
end;
$$;
revoke all on function public.ivt_pos_usage_rollup(uuid, date) from public, anon, authenticated;
grant execute on function public.ivt_pos_usage_rollup(uuid, date) to service_role;

alter table public.ivt_pos_usage_monthly enable row level security;
alter table public.ivt_pos_rolled_days enable row level security;
