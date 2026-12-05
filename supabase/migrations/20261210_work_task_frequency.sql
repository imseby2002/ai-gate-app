-- =============================================
-- 工作回報：每 N 週／每 N 月（every）、每期需完成次數（times）、不定時（adhoc）
-- 同一週期可提交多次（seq），完成＝有效提交數 ≥ times
-- =============================================

alter table public.work_report_tasks
  add column if not exists every int not null default 1 check (every between 1 and 12),
  add column if not exists times int not null default 1 check (times between 1 and 31);

alter table public.work_report_tasks drop constraint if exists work_report_tasks_frequency_check;
alter table public.work_report_tasks add constraint work_report_tasks_frequency_check
  check (frequency in ('daily', 'weekly', 'monthly', 'adhoc'));

alter table public.work_report_submissions add column if not exists seq int not null default 1;
alter table public.work_report_submissions drop constraint if exists work_report_submissions_task_id_period_start_employee_id_key;
alter table public.work_report_submissions drop constraint if exists work_report_submissions_task_period_emp_seq_key;
alter table public.work_report_submissions add constraint work_report_submissions_task_period_emp_seq_key
  unique (task_id, period_start, employee_id, seq);
