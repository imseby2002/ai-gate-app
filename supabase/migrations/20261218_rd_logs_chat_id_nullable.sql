-- 手動新增／匯入的研發日誌沒有對應的討論 AI 對話，chat_id 允許為空
alter table public.rd_logs alter column chat_id drop not null;
