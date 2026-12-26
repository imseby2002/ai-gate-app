-- 目標任務依計畫書逐項執行：記錄每個工作項目的狀態（done/skipped）、完成結果與已做過的動作，
-- 供 engine 每輪只做下一個到期項目、逾時重試時不重做。
ALTER TABLE public.agent_missions
  ADD COLUMN IF NOT EXISTS task_progress JSONB NOT NULL DEFAULT '{}';
