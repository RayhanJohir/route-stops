-- Route Stops: each signed-in user gets their own private list of places.
-- Paste into Supabase → SQL Editor → New query → Run.

create table if not exists public.places (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null default auth.uid() references auth.users(id) on delete cascade,
  list            text not null default 'food' check (list in ('food', 'trips')),
  name            text not null,
  kind            text,              -- Restaurant, Park, All You Can Eat...
  what            text,              -- short description
  halal           text,              -- Yes / No / Not stated
  best_time       text,              -- trips: best season/time to go
  address         text,              -- address or Maps search text
  lat             double precision,
  lng             double precision,
  google_place_id text,
  source_url      text,              -- the reel link it came from
  caption         text,
  created_at      timestamptz not null default now()
);

create index if not exists places_user_id_idx on public.places (user_id);

-- Row-level security: nobody can see or touch anyone else's places.
alter table public.places enable row level security;

create policy "read own places"   on public.places for select to authenticated using (auth.uid() = user_id);
create policy "add own places"    on public.places for insert to authenticated with check (auth.uid() = user_id);
create policy "edit own places"   on public.places for update to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "delete own places" on public.places for delete to authenticated using (auth.uid() = user_id);
