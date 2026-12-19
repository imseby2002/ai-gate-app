-- 研發／行銷日誌的翻譯快取：{ "zh-TW": { "title", "summary", "src" } }，src 為原文雜湊，原文改了就重翻
alter table public.rd_logs add column if not exists translations jsonb not null default '{}'::jsonb;
alter table public.mkt_logs add column if not exists translations jsonb not null default '{}'::jsonb;
