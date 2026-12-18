-- 研發／行銷日誌的 AI 分析結果
alter table public.rd_logs add column if not exists ai_analysis text;
alter table public.rd_logs add column if not exists ai_analyzed_at timestamptz;
alter table public.rd_logs add column if not exists ai_analyzed_by text;
alter table public.mkt_logs add column if not exists ai_analysis text;
alter table public.mkt_logs add column if not exists ai_analyzed_at timestamptz;
alter table public.mkt_logs add column if not exists ai_analyzed_by text;
