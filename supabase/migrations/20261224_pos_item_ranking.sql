-- POS 每日營收：品項排行（期間內依品項彙總，可限定門市）
create or replace function public.pos_item_ranking(p_owner uuid, p_from date, p_to date, p_store text default null)
returns table (item_id text, item_name text, item_type text, item_class text, unit_name text, quantity numeric, revenue_net numeric, revenue_gross numeric, stores bigint)
language sql stable
set search_path = public
as $$
  select i.item_id, max(i.item_name), max(i.item_type), max(i.item_class), max(i.unit_name),
         sum(coalesce(i.quantity, 0)), sum(coalesce(i.revenue_net, 0)), sum(coalesce(i.revenue_gross, 0)),
         count(distinct i.store_uid)
  from pos_daily_items i
  where i.owner_id = p_owner and i.source = 'fabi'
    and i.sales_date >= p_from and i.sales_date <= p_to
    and (p_store is null or i.store_code = p_store)
  group by i.item_id
  having sum(coalesce(i.quantity, 0)) <> 0 or sum(coalesce(i.revenue_net, 0)) <> 0
$$;

revoke all on function public.pos_item_ranking(uuid, date, date, text) from public, anon, authenticated;
