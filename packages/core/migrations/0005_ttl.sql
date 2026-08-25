-- TTL headroom per managed contract entry. An archived account is a support
-- ticket at best and lost access at worst, so this table is what the worker
-- watches. `live_until_ledger` is chain truth as of `checked_at_ledger`.
create table ttl_watch (
  contract           text not null,
  -- Instance entries archive as a unit; persistent data entries archive
  -- individually. Both are restorable. Temporary entries are NOT — they are
  -- deleted forever, so they are tracked here only to alert, never to top up.
  entry_kind         text not null check (entry_kind in ('instance', 'persistent', 'temporary')),
  network            text not null check (network in ('testnet', 'public')),
  live_until_ledger  bigint not null,
  checked_at_ledger  bigint not null,
  -- Null until the worker has ever topped this entry up.
  last_topup_ledger  bigint,
  archived           boolean not null default false,
  updated_at         timestamptz not null default now(),
  primary key (contract, entry_kind)
);

create index ttl_watch_headroom on ttl_watch (network, live_until_ledger);
create index ttl_watch_archived on ttl_watch (archived) where archived;

-- Every top-up and restore attempt, successful or not. Rent spend feeds unit
-- economics (#12) directly, so cost is recorded per attempt rather than summed.
create table ttl_operations (
  id             uuid primary key default gen_random_uuid(),
  contract       text not null,
  entry_kind     text not null,
  -- 'extend' bumps a live entry; 'restore' brings back an archived one.
  operation      text not null check (operation in ('extend', 'restore')),
  status         text not null default 'pending'
                 check (status in ('pending', 'submitted', 'succeeded', 'failed')),
  -- Ledger headroom before and after, so a no-op extension is visible.
  from_ledger    bigint,
  to_ledger      bigint,
  -- Stroops. Null until the transaction resolves.
  fee_charged    bigint,
  tx_hash        text,
  reason         text,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);

create index ttl_operations_contract on ttl_operations (contract, created_at desc);
create index ttl_operations_open on ttl_operations (status) where status in ('pending', 'submitted');

-- Operator-facing alerts. Raised well before archival so there is time to act,
-- and resolved automatically once headroom recovers.
create table ttl_alerts (
  id            uuid primary key default gen_random_uuid(),
  contract      text not null,
  entry_kind    text not null,
  severity      text not null check (severity in ('warning', 'critical', 'archived')),
  message       text not null,
  ledgers_left  bigint,
  resolved_at   timestamptz,
  created_at    timestamptz not null default now()
);

-- One open alert per contract/kind/severity; re-raising updates nothing.
create unique index ttl_alerts_open
  on ttl_alerts (contract, entry_kind, severity)
  where resolved_at is null;
