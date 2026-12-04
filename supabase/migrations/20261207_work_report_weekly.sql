-- 工作回報：目標工作每週報表（越南時間；weekly_weekday 0=週日…6=週六；weekly_sent_on 防重複）
alter table public.work_report_settings add column if not exists weekly_enabled boolean not null default true;
alter table public.work_report_settings add column if not exists weekly_weekday int not null default 1 check (weekly_weekday between 0 and 6);
alter table public.work_report_settings add column if not exists weekly_hour int not null default 9 check (weekly_hour between 0 and 23);
alter table public.work_report_settings add column if not exists weekly_sent_on date;
