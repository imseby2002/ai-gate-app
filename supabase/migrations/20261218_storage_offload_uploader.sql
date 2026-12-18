-- 記錄上傳者：巡檢錄影／照片顯示「是誰上傳的」。
-- 既有列 uploaded_by/uploader_name 為 null（舊檔無上傳者資訊）。
alter table public.storage_offload
  add column if not exists uploaded_by uuid,
  add column if not exists uploader_name text;
