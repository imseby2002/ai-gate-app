-- 上傳即時卸載：使用者上傳檔案進 Supabase 後，由每分鐘 cron 盡快搬到系統 Google Drive，
-- Supabase 只保留縮圖（thumb_path）。觀看時由 /api/.../stream 代理串流 Drive 內容。
-- 與 storage_archive（30 天未引用舊檔歸檔）不同：此表針對「新上傳檔」近即時卸載並保留縮圖。
create table if not exists public.storage_offload (
  id uuid primary key default gen_random_uuid(),
  bucket text not null,
  path text not null,              -- 原始檔在 Supabase storage 的路徑
  owner_id uuid,
  kind text,                       -- video / photo / other
  drive_file_id text,              -- 搬到 Drive 後的檔案 id；null = 尚未搬移
  thumb_bucket text,               -- 縮圖所在 bucket（通常同原 bucket）
  thumb_path text,                 -- 保留在 Supabase 的縮圖路徑；null = 無縮圖
  size bigint not null default 0,
  mimetype text,
  status text not null default 'pending',  -- pending / done / failed
  error text,
  attempts int not null default 0,
  created_at timestamptz not null default now(),
  offloaded_at timestamptz
);

create unique index if not exists storage_offload_path on public.storage_offload (bucket, path);
create index if not exists storage_offload_owner on public.storage_offload (owner_id);
create index if not exists storage_offload_pending on public.storage_offload (created_at) where status = 'pending';

alter table public.storage_offload enable row level security;

drop policy if exists storage_offload_owner_select on public.storage_offload;
create policy storage_offload_owner_select on public.storage_offload
  for select using (owner_id = auth.uid());
