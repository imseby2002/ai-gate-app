-- 手機中繼（Android 手機用個人 LINE 自動把通知發到指定聊天室／群組，例如船公司賞鯨群組）
create table if not exists phone_relay_devices (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null,
  name text not null default '',
  token_hash text unique,
  pair_code_hash text,
  pair_expires_at timestamptz,
  paired_at timestamptz,
  last_seen_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists phone_relay_devices_owner_idx on phone_relay_devices(owner_id);
alter table phone_relay_devices enable row level security;
create policy phone_relay_devices_admin on phone_relay_devices for all using (is_admin());

create table if not exists phone_relay_jobs (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null,
  device_id uuid references phone_relay_devices(id) on delete cascade,
  app text not null default 'line',
  chat_name text not null,
  text text not null,
  source text not null default '',
  status text not null default 'queued' check (status in ('queued','sending','sent','failed')),
  attempts integer not null default 0,
  error text,
  claimed_at timestamptz,
  sent_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists phone_relay_jobs_device_idx on phone_relay_jobs(device_id, status, created_at);
create index if not exists phone_relay_jobs_owner_idx on phone_relay_jobs(owner_id, created_at desc);
alter table phone_relay_jobs enable row level security;
create policy phone_relay_jobs_admin on phone_relay_jobs for all using (is_admin());
