-- 客服出站：記錄送出結果
alter table connector_cs_messages
  add column if not exists sent_at         timestamptz,
  add column if not exists sent_message_id text,
  add column if not exists send_error      text;
-- draft_status 新增可能值：to_send（待連接器送）、sent（已送）、send_failed（送出失敗）
comment on column connector_cs_messages.draft_status is 'new / to_send / sent / send_failed / dismissed';
