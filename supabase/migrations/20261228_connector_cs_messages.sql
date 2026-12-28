-- OTA 連接器客服入站：存連接器讀到的客人訊息＋AI 草稿（草稿先給房東看，不自動送）。
create table if not exists connector_cs_messages (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references auth.users(id) on delete cascade,
  platform       text not null default 'booking_com',
  reservation_id text,
  guest_name     text,
  message_id     text not null,
  content        text,
  sender         text,                                  -- GUEST / PARTNER
  msg_created_at timestamptz,
  draft_reply    text,
  draft_provider text,
  draft_status   text not null default 'new',           -- new / sent / dismissed
  created_at     timestamptz not null default now(),
  unique (user_id, message_id)
);
alter table connector_cs_messages enable row level security;
create policy "connector_cs_messages: owner read"
  on connector_cs_messages for select using (auth.uid() = user_id);
create index if not exists connector_cs_messages_user_created
  on connector_cs_messages(user_id, created_at desc);
comment on table connector_cs_messages is 'OTA 連接器讀到的客人訊息與 AI 回覆草稿（入站，不自動送）';
