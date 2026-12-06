-- 工作回報：主管每日完成率報表設定（越南時間整點；report_sent_on 防重複寄送）
alter table public.work_report_settings add column if not exists report_enabled boolean not null default true;
alter table public.work_report_settings add column if not exists report_hour int not null default 21 check (report_hour between 0 and 23);
alter table public.work_report_settings add column if not exists report_sent_on date;
