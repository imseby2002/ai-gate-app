-- 連接器（FABI／IVT）登入失敗時，由主 app 透過 LINE 手機中繼通知（每家公司一組設定）
create table if not exists public.pos_connector_settings (
  owner_id uuid primary key references public.profiles(id) on delete cascade,
  alert_enabled boolean not null default true,
  alert_chat text,                       -- LINE 聊天室／群組名稱（手機中繼用名稱找聊天室）
  alert_device_id uuid,                  -- 指定手機；空白＝第一支已配對手機
  last_alerts jsonb not null default '{}'::jsonb,  -- { kind: ISO 時間 }，節流用
  updated_at timestamptz not null default now()
);
alter table public.pos_connector_settings enable row level security;
