-- Run this once in Supabase: SQL Editor > New query > Run.
-- Vedrix POS keeps its shared stores, orders, inventory, users, and receipts
-- together in one versioned state document.

create table if not exists public.pos_state (
  id text primary key,
  state jsonb not null,
  updated_at timestamptz not null default now()
);

alter table public.pos_state enable row level security;

-- Archived batches (>15-day completed receipts, expired coupons, old waste)
-- moved out of the active state. One row per batch; payload is
-- {"orders":[...],"coupons":[...],"waste":[...]}.
--
-- IMPORTANT: production may already keep archived batches in a private
-- recovery/archive table created outside this repo. Do NOT run this section
-- against production until you have checked what already exists there. If an
-- archive table already exists under another name/shape, keep it and point
-- the backup/archive tools at it with SUPABASE_ARCHIVE_TABLE instead; the
-- tools accept payload/state/data/batch JSON columns. This definition is the
-- canonical shape for a fresh project.
create table if not exists public.pos_archive_batches (
  id text primary key,
  archived_at timestamptz not null default now(),
  payload jsonb not null
);

alter table public.pos_archive_batches enable row level security;

-- No public policies are created. Vedrix POS writes through its server using
-- SUPABASE_SERVICE_ROLE_KEY, which must never be placed in browser code.
-- The backup/archive tools (scripts/) likewise use the service-role key from
-- a private env file only, and must never be given the anon key.
