-- POS 每日營收：品項 × 門市 比較（期間內彙總）
create or replace function public.pos_item_store_matrix(p_owner uuid, p_from date, p_to date)
returns table (item_id text, store_code text, quantity numeric, revenue_net numeric)
language sql stable
set search_path = public
as $$
  select i.item_id, coalesce(i.store_code, '(未對應)'), sum(coalesce(i.quantity, 0)), sum(coalesce(i.revenue_net, 0))
  from pos_daily_items i
  where i.owner_id = p_owner and i.source = 'fabi'
    and i.sales_date >= p_from and i.sales_date <= p_to
  group by 1, 2
  having sum(coalesce(i.quantity, 0)) <> 0 or sum(coalesce(i.revenue_net, 0)) <> 0
$$;

revoke all on function public.pos_item_store_matrix(uuid, date, date) from public, anon, authenticated;
