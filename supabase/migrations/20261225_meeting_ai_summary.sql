-- 會議 AI 整理（摘要、決議、待辦、未決問題）
alter table public.meetings
  add column if not exists ai_summary jsonb,
  add column if not exists ai_summary_at timestamptz,
  add column if not exists ai_summary_lines integer,
  add column if not exists ai_summary_by uuid;
