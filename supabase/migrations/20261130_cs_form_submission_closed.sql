-- 自建表單提交紀錄結案（例如賞鯨與船公司結帳完成後勾選結案）
alter table cs_form_submissions add column if not exists closed_at timestamptz;
