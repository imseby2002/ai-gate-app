-- 出納多門市分攤：[{ code, amount }]，amount 留空＝平均分攤
alter table public.hr_cashflow add column if not exists store_alloc jsonb;
