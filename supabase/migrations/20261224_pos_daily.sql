-- POS 每日營收（FABI／iPOS）：由瀏覽器擴充套件連接器每天自動送入
create table if not exists public.pos_connector_keys (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles(id) on delete cascade,
  name text not null default '',
  key_hash text not null unique,
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz,
  last_status text,
  revoked_at timestamptz
);
create index if not exists idx_pos_connector_keys_owner on public.pos_connector_keys(owner_id);

create table if not exists public.pos_store_map (
  owner_id uuid not null references public.profiles(id) on delete cascade,
  source text not null default 'fabi',
  store_uid text not null,
  store_name text not null default '',
  store_code text,
  updated_at timestamptz not null default now(),
  primary key (owner_id, source, store_uid)
);

create table if not exists public.pos_daily_stores (
  owner_id uuid not null references public.profiles(id) on delete cascade,
  source text not null default 'fabi',
  sales_date date not null,
  store_uid text not null,
  store_name text not null default '',
  store_code text,
  tran_count numeric not null default 0,
  revenue_gross numeric not null default 0,
  revenue_net numeric not null default 0,
  discount_amount numeric not null default 0,
  discount_extra_amount numeric not null default 0,
  discount_detail_amount numeric not null default 0,
  partner_marketing_amount numeric not null default 0,
  voucher_amount numeric not null default 0,
  vat_amount numeric not null default 0,
  ship_fee_amount numeric not null default 0,
  commission_amount numeric not null default 0,
  imported_at timestamptz not null default now(),
  primary key (owner_id, source, sales_date, store_uid)
);
create index if not exists idx_pos_daily_stores_date on public.pos_daily_stores(owner_id, sales_date desc);

create table if not exists public.pos_daily_items (
  owner_id uuid not null references public.profiles(id) on delete cascade,
  source text not null default 'fabi',
  sales_date date not null,
  store_uid text not null,
  store_code text,
  item_id text not null,
  item_name text not null default '',
  unit_name text,
  item_type text,
  item_class text,
  quantity numeric not null default 0,
  revenue_gross numeric not null default 0,
  revenue_net numeric not null default 0,
  discount_amount numeric not null default 0,
  partner_marketing_amount numeric not null default 0,
  commission_amount numeric not null default 0,
  deduct_tax_amount numeric not null default 0,
  primary key (owner_id, source, sales_date, store_uid, item_id)
);
create index if not exists idx_pos_daily_items_date on public.pos_daily_items(owner_id, sales_date desc);

alter table public.pos_connector_keys enable row level security;
alter table public.pos_store_map enable row level security;
alter table public.pos_daily_stores enable row level security;
alter table public.pos_daily_items enable row level security;
