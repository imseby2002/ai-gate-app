-- 素材歸檔：把 Storage 中沒被引用的舊檔搬到 Google Drive（系統備份連結的帳號），可隨時還原回原路徑
create table if not exists public.storage_archive (
  id uuid primary key default gen_random_uuid(),
  bucket text not null,
  path text not null,
  owner_id uuid,
  drive_file_id text not null,
  size bigint not null default 0,
  mimetype text,
  file_created_at timestamptz,
  archived_at timestamptz not null default now(),
  restored_at timestamptz
);

create unique index if not exists storage_archive_active_path
  on public.storage_archive (bucket, path) where restored_at is null;
create index if not exists storage_archive_owner on public.storage_archive (owner_id) where restored_at is null;

alter table public.storage_archive enable row level security;

drop policy if exists storage_archive_owner_select on public.storage_archive;
create policy storage_archive_owner_select on public.storage_archive
  for select using (owner_id = auth.uid());

-- 找出可歸檔的檔案：超過指定天數、且檔名沒出現在任何業務資料表（行事曆、產品圖、品牌、活動、審核、技能輸出等）
create or replace function public.storage_archive_candidates(p_bucket text, p_min_age_days int, p_limit int default 500)
returns table (path text, size bigint, mimetype text, created_at timestamptz)
language sql
security definer
set search_path = public, storage
as $$
  with refs as (
    select coalesce(string_agg(x, ' '), '') t from (
      select note::text x from mkt_calendar
      union all select images::text from mkt_product_profiles
      union all select coalesce(summary::text, '') || coalesce(details::text, '') from agent_approvals
      union all select description::text from user_feedback
      union all select unit_data::text from marketing_campaigns
      union all select output::text from skill_runs
      union all select files::text from mkt_brand
      union all select data::text from company_data
      union all select state::text from agent_runs
      union all select progress_log::text from agent_missions
      union all select outputs::text from mkt_content
    ) s where x is not null
  )
  select o.name, coalesce((o.metadata->>'size')::bigint, 0), o.metadata->>'mimetype', o.created_at
  from storage.objects o, refs r
  where o.bucket_id = p_bucket
    and o.created_at < now() - make_interval(days => greatest(p_min_age_days, 1))
    and position(o.name in r.t) = 0
  order by o.created_at
  limit p_limit
$$;

revoke all on function public.storage_archive_candidates(text, int, int) from public, anon, authenticated;
grant execute on function public.storage_archive_candidates(text, int, int) to service_role;
