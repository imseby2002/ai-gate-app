-- 工作回報：目標工作每月報表（越南時間；monthly_day 1～28；monthly_sent_on 防重複）
alter table public.work_report_settings add column if not exists monthly_enabled boolean not null default true;
alter table public.work_report_settings add column if not exists monthly_day int not null default 1 check (monthly_day between 1 and 28);
alter table public.work_report_settings add column if not exists monthly_hour int not null default 9 check (monthly_hour between 0 and 23);
alter table public.work_report_settings add column if not exists monthly_sent_on date;
