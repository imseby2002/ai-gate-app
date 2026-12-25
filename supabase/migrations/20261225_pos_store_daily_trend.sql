-- POS 每日營收：門市每日趨勢（可限定單一品項或類型）
create or replace function public.pos_store_daily_trend(p_owner uuid, p_from date, p_to date, p_item text default null, p_type text default null, p_hide_free boolean default true)
returns table (sales_date date, store_code text, quantity numeric, revenue_net numeric)
language sql stable
set search_path = public
as $$
  select i.sales_date, coalesce(i.store_code, '(未對應)'), sum(coalesce(i.quantity, 0)), sum(coalesce(i.revenue_net, 0))
  from pos_daily_items i
  where i.owner_id = p_owner and i.source = 'fabi'
    and i.sales_date >= p_from and i.sales_date <= p_to
    and (p_item is null or i.item_id = p_item)
    and (p_type is null or coalesce(nullif(i.item_type, ''), '（未分類）') = p_type)
    and (not p_hide_free or coalesce(i.revenue_net, 0) <> 0)
  group by 1, 2
$$;

revoke all on function public.pos_store_daily_trend(uuid, date, date, text, text, boolean) from public, anon, authenticated;
