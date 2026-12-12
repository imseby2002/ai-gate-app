-- 收件匣「回覆這則訊息」：記下客人訊息在原平台的 id（LINE 另存 quoteToken），以及真人回覆引用的是哪一則
alter table public.cs_messages
  add column if not exists platform_msg_id text,
  add column if not exists quote_token text,
  add column if not exists reply_to_id uuid,
  add column if not exists reply_to_text text;
