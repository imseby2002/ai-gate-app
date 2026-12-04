-- 工作回報：逾期未完成自動通知主管（每天越南時間整點檢查「昨天到期仍未完成」；overdue_sent_on 防重複）
alter table public.work_report_settings add column if not exists overdue_enabled boolean not null default true;
alter table public.work_report_settings add column if not exists overdue_hour int not null default 9 check (overdue_hour between 0 and 23);
alter table public.work_report_settings add column if not exists overdue_sent_on date;
