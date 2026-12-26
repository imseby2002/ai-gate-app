-- 會議 AI 整理：依語言分別存放 { "vi": { summary, at, lines, by }, "en": {...} }（繁中沿用 ai_summary 欄位）
alter table public.meetings add column if not exists ai_summaries jsonb not null default '{}'::jsonb;
