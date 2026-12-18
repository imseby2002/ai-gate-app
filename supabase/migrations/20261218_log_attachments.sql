-- 研發日誌記錄建立者；研發／行銷日誌可附檔（存 log-files 私有 bucket）
alter table public.rd_logs add column if not exists user_id uuid references public.profiles(id) on delete set null;
alter table public.rd_logs add column if not exists user_name text not null default '';
alter table public.rd_logs add column if not exists attachments jsonb not null default '[]'::jsonb;
alter table public.mkt_logs add column if not exists attachments jsonb not null default '[]'::jsonb;
insert into storage.buckets (id, name, public, file_size_limit)
values ('log-files', 'log-files', false, 52428800)
on conflict (id) do nothing;
