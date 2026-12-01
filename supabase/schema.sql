-- Reelbook — database schema
-- Run this once in the SQL editor of your Supabase project (Dashboard → SQL → New query).
-- Safe to re-run: every statement is idempotent.

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

-- A reel the user pasted from the app, waiting for Claude Code to turn it into a sheet.
create table if not exists public.requests (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null default auth.uid() references auth.users (id) on delete cascade,
  url          text not null,
  status       text not null default 'queued' check (status in ('queued', 'processing', 'done', 'error')),
  theme        text,            -- hint only: the theme page the link was pasted from
  slug         text,            -- set when the sheet is published
  note         text,            -- error details (who can act on a failure: requests.reason, below)
  created_at   timestamptz not null default now(),
  processed_at timestamptz
);

-- One exercise sheet, or one session (several exercises in one page).
create table if not exists public.sheets (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid() references auth.users (id) on delete cascade,
  slug       text not null,
  kind       text not null default 'sheet' check (kind in ('sheet', 'session')),
  theme      text not null,     -- strength | yoga | fight (see app/config.js)
  "group"    text not null,     -- muscle group / technique family, free text
  title      text not null,
  summary    text not null default '',
  duration   text not null default '',
  thumbnail  text not null default '',  -- storage path, relative to <user_id>/<slug>/
  source     jsonb not null default '{}'::jsonb,  -- {author, url, platform}
  exercises  jsonb not null default '[]'::jsonb,  -- sessions only: [{anchor,title,group,summary,thumbnail}]
  html       text not null,     -- the sheet body (see templates/)
  added_at   timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, slug)
);

-- Personal notes, one per sheet.
create table if not exists public.notes (
  user_id    uuid not null default auth.uid() references auth.users (id) on delete cascade,
  slug       text not null,
  body       text not null default '',
  updated_at timestamptz not null default now(),
  primary key (user_id, slug)
);

create index if not exists requests_user_status_idx on public.requests (user_id, status, created_at);
create index if not exists sheets_user_theme_idx on public.sheets (user_id, theme, "group");

-- ---------------------------------------------------------------------------
-- Row level security: every row belongs to the signed-in user, nothing is shared.
-- ---------------------------------------------------------------------------

alter table public.requests enable row level security;
alter table public.sheets   enable row level security;
alter table public.notes    enable row level security;

drop policy if exists "own requests" on public.requests;
create policy "own requests" on public.requests
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

drop policy if exists "own sheets" on public.sheets;
create policy "own sheets" on public.sheets
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

drop policy if exists "own notes" on public.notes;
create policy "own notes" on public.notes
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

-- ---------------------------------------------------------------------------
-- Storage: one private bucket, one folder per user (<user_id>/<slug>/img/...).
-- ---------------------------------------------------------------------------

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('sheets', 'sheets', false, 5242880, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do nothing;

drop policy if exists "own sheet files read"   on storage.objects;
drop policy if exists "own sheet files insert" on storage.objects;
drop policy if exists "own sheet files update" on storage.objects;
drop policy if exists "own sheet files delete" on storage.objects;

create policy "own sheet files read" on storage.objects for select to authenticated
  using (bucket_id = 'sheets' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "own sheet files insert" on storage.objects for insert to authenticated
  with check (bucket_id = 'sheets' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "own sheet files update" on storage.objects for update to authenticated
  using (bucket_id = 'sheets' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "own sheet files delete" on storage.objects for delete to authenticated
  using (bucket_id = 'sheets' and (storage.foldername(name))[1] = auth.uid()::text);

-- ---------------------------------------------------------------------------
-- Housekeeping
-- ---------------------------------------------------------------------------

create or replace function public.touch_updated_at() returns trigger language plpgsql as $$
begin new.updated_at = now(); return new; end $$;

drop trigger if exists sheets_touch on public.sheets;
create trigger sheets_touch before update on public.sheets
  for each row execute function public.touch_updated_at();

drop trigger if exists notes_touch on public.notes;
create trigger notes_touch before update on public.notes
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------------
-- Notebooks (themes) chosen by each user: built-in ones turned on, or custom ones.
-- ---------------------------------------------------------------------------

create table if not exists public.user_themes (
  user_id     uuid not null default auth.uid() references auth.users (id) on delete cascade,
  id          text not null,                 -- built-in id (see app/config.js) or custom-<slug>
  title       text not null,
  description text not null default '',      -- custom notebooks: what goes in, read by the skill
  groups      jsonb not null default '[]'::jsonb,
  builtin     boolean not null default true,
  position    int not null default 0,
  created_at  timestamptz not null default now(),
  primary key (user_id, id)
);

alter table public.user_themes enable row level security;
drop policy if exists "own themes" on public.user_themes;
create policy "own themes" on public.user_themes
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

-- ---------------------------------------------------------------------------
-- Sessions (v2): an ordered list of exercise sheets, each with its own dose.
-- Added after the first release: re-run this whole file to create it (idempotent).
-- ---------------------------------------------------------------------------

create table if not exists public.sessions (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid() references auth.users (id) on delete cascade,
  slug       text not null,
  theme      text not null,     -- the notebook the session belongs to (user_themes.id)
  title      text not null,
  format     text not null default '',            -- free text: « 5 rounds · 60 s rest »
  why        text not null default '',            -- video sessions only, written by Claude
  key_points jsonb not null default '[]'::jsonb,  -- video sessions only: ["…", "…"]
  source     jsonb not null default '{}'::jsonb,  -- {author, url, platform}; empty for user sessions
  origin     text not null default 'user' check (origin in ('video', 'user')),
  thumbnail  text not null default '',            -- storage path <user_id>/<sheet slug>/img/...; first item's if empty
  items      jsonb not null default '[]'::jsonb,  -- ordered [{slug, dose}]; slug = sheets.slug
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, slug)
);

create index if not exists sessions_user_theme_idx on public.sessions (user_id, theme);

alter table public.sessions enable row level security;
drop policy if exists "own sessions" on public.sessions;
create policy "own sessions" on public.sessions
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

drop trigger if exists sessions_touch on public.sessions;
create trigger sessions_touch before update on public.sessions
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------------
-- Practice log: one row each time a sheet or a session is done (« Done today »).
-- Added after sessions: re-run this whole file to create it (idempotent, additive: nothing else changes).
-- A backend without it keeps working: the app hides every practice control and count.
-- ---------------------------------------------------------------------------

create table if not exists public.practice_log (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid() references auth.users (id) on delete cascade,
  slug       text not null,                       -- a sheet slug, or session/<slug> (same key as notes)
  done_on    date not null default current_date,
  text       text not null default '',            -- free text: « 12 kg, 3x10 »
  created_at timestamptz not null default now()
);

create index if not exists practice_log_user_slug_idx on public.practice_log (user_id, slug, done_on desc);

alter table public.practice_log enable row level security;
drop policy if exists "own practice log" on public.practice_log;
create policy "own practice log" on public.practice_log
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

-- ---------------------------------------------------------------------------
-- Full-text search: the visible text of each sheet (kit pills first, at most 4 000 characters), written by
-- `rb.py publish`. Sheets published before it hold '' until `rb.py backfill-search` fills them.
-- Added after the practice log: re-run this whole file to create it (idempotent, additive: nothing else changes).
-- A backend without it keeps working: the app searches titles, summaries, groups, notebooks, authors and notes.
-- ---------------------------------------------------------------------------

alter table public.sheets add column if not exists search_text text not null default '';

-- ---------------------------------------------------------------------------
-- Faceted library (L23): the structured tags of a sheet, {"zone": [], "gear": [], "minutes": n | null, "type": ""},
-- values from the fixed vocabulary of app/config.js (`facets`), written by `rb.py publish` from meta.json. Sheets
-- published before it hold {} until `rb.py backfill-tags` derives them (group, title, search text, duration).
-- Added after the full-text search: re-run this whole file to create it (idempotent, additive: nothing else changes).
-- A backend without it keeps working: the app searches as before, without the facet chips.
-- ---------------------------------------------------------------------------

alter table public.sheets add column if not exists tags jsonb not null default '{}'::jsonb;
create index if not exists sheets_tags_idx on public.sheets using gin (tags);

-- ---------------------------------------------------------------------------
-- Failure reason (P8 R3): requests.reason says who can act on a video that failed. The app shows the fix (sign in
-- again, then « I signed in, try again »), the reason in plain words for a video nobody can read (Remove only), or
-- « We're retrying » / « Not started » for a failure Reelbook or the computer tries again. Null until the video
-- fails; requests.note keeps the free-text detail. Written by `rb.py error --reason` (and later by the hosted
-- processing). Added after the faceted library: re-run this whole file to create it (idempotent, additive: nothing
-- else changes). A backend without it keeps working: the app reads every failure as « other » (Try again).
-- 'too_long' (P10 slice 2, decision 18): a video over the length limit, refused by the hosted server before the
-- download (worker_settle, section « P10 slice 2 » below); `rb.py` never writes it. Kept in this one check (not added
-- later) so that a re-run of the whole file never meets a too_long row before the check that allows it.
-- ---------------------------------------------------------------------------

alter table public.requests add column if not exists reason text;
alter table public.requests drop constraint if exists requests_reason_check;
alter table public.requests add constraint requests_reason_check
  check (reason in ('signin_required','quota','needs_computer',
                    'private','removed','restricted','not_video',
                    'fetch_blocked','processing_failed','daily_cap','other','too_long'));

-- ---------------------------------------------------------------------------
-- Capture keys (L28): the iPhone shortcut (Share Sheet → Reelbook) sends a video link to the Edge Function
-- `add-link` (supabase/functions/add-link) with `Authorization: Bearer <key>`. The app creates the key in Settings,
-- shows it once and stores only its SHA-256 (token_hash); the function looks the hash up with the service role and
-- queues the link as a requests row of that account (the quota trigger of requests, below, applies). One active key
-- per account; a revoked key stays revoked. window_start / window_count: the function's rate limit (10 links a minute
-- per key). Added after the quotas, written before their section: re-run this whole file to
-- create it (idempotent, additive: nothing else changes).
-- A backend without it keeps working: Settings hides the « iPhone shortcut » section. The table is what shows that
-- section: deploy the function first (`supabase functions deploy add-link --no-verify-jwt`), then run this section,
-- so that no key is ever made for a function that is not there.
-- ---------------------------------------------------------------------------

create table if not exists public.capture_tokens (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null default auth.uid() references auth.users (id) on delete cascade,
  token_hash   text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  label        text not null default '' check (char_length(label) <= 60),
  created_at   timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at   timestamptz,
  window_start timestamptz not null default now(),
  window_count int not null default 0
);

create unique index if not exists capture_tokens_one_active on public.capture_tokens (user_id) where revoked_at is null;

alter table public.capture_tokens enable row level security;
drop policy if exists "own capture tokens" on public.capture_tokens;
create policy "own capture tokens" on public.capture_tokens
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

-- The app writes a new key (label, hash) and a revocation; the hash, the dates and the rate-limit counters are
-- written by the database and the function only (service role).
revoke all on public.capture_tokens from anon;
revoke insert, update on public.capture_tokens from authenticated;
grant select, delete on public.capture_tokens to authenticated;
grant insert (label, token_hash), update (label, revoked_at) on public.capture_tokens to authenticated;

create or replace function public.capture_tokens_guard() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    new.created_at := now(); new.last_used_at := null; new.revoked_at := null;
    new.window_start := now(); new.window_count := 0;
  elsif old.revoked_at is not null then
    new.revoked_at := old.revoked_at;   -- a revoked key is never used again
  end if;
  return new;
end $$;

drop trigger if exists capture_tokens_guard on public.capture_tokens;
create trigger capture_tokens_guard before insert or update on public.capture_tokens
  for each row execute function public.capture_tokens_guard();
revoke execute on function public.capture_tokens_guard() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Quotas per account (L29): what one account may add to a shared backend. Defaults: 10 video links a day
-- (requests added since midnight UTC), 300 sheets (rows of public.sheets; the sessions table is not counted),
-- 200 MB of photos (the account's files in the sheets bucket). A row of account_quotas overrides them for one account
-- (a null column keeps the default). Enforced by the database, whatever the client: triggers on requests and sheets,
-- and the storage insert / update policies. Limits only refuse what would add: nothing already stored is touched,
-- and republishing a sheet the account already has is never refused by the sheet count.
-- Your own backend: lift the limits of your account with one insert (README, « Limits on a shared backend »):
--   insert into public.account_quotas (user_id, max_requests_per_day, max_sheets, max_storage_mb, note)
--   values ('<your user id>', 1000, 100000, 100000, 'owner') on conflict (user_id) do nothing;
-- Added after the faceted library: re-run this whole file to create it (idempotent, additive: nothing else changes).
-- A backend without it keeps working: no limit, and the app hides the usage line of Settings.
-- ---------------------------------------------------------------------------

create table if not exists public.account_quotas (
  user_id              uuid primary key references auth.users (id) on delete cascade,
  max_requests_per_day int check (max_requests_per_day >= 0),   -- null: the default (10)
  max_sheets           int check (max_sheets >= 0),             -- null: the default (300)
  max_storage_mb       int check (max_storage_mb >= 0),         -- null: the default (200)
  note                 text                                     -- why (« maintainer », « asked on 4 Nov »)
);

-- A user reads its own row (the app shows its limits), never writes one: only the SQL editor (or the service role) does.
alter table public.account_quotas enable row level security;
drop policy if exists "own quota read" on public.account_quotas;
create policy "own quota read" on public.account_quotas
  for select to authenticated using (user_id = auth.uid());
revoke insert, update, delete, truncate on public.account_quotas from anon, authenticated;

create index if not exists requests_user_created_idx on public.requests (user_id, created_at);

-- The limits of one account: its account_quotas row, or the defaults.
create or replace function public.quota_limits(uid uuid)
returns table (max_requests_per_day int, max_sheets int, max_storage_mb int)
language sql stable security definer set search_path = '' as $$
  select coalesce(q.max_requests_per_day, 10), coalesce(q.max_sheets, 300), coalesce(q.max_storage_mb, 200)
  from (select 1) as one left join public.account_quotas q on q.user_id = uid
$$;

-- What one account uses now: links added today (UTC), sheet rows, bytes of photos under <uid>/ in the sheets bucket.
create or replace function public.quota_usage(uid uuid)
returns table (requests_today int, sheets int, storage_bytes bigint)
language sql stable security definer set search_path = '' as $$
  select
    (select count(*)::int from public.requests r
      where r.user_id = uid and r.created_at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc'),
    (select count(*)::int from public.sheets s where s.user_id = uid),
    (select coalesce(sum(case when o.metadata->>'size' ~ '^[0-9]+$' then (o.metadata->>'size')::bigint end), 0)::bigint
      from storage.objects o where o.bucket_id = 'sheets' and o.name like uid::text || '/%')
$$;

-- Internal: another account's limits or usage are nobody's business (the triggers run them as their owner).
revoke execute on function public.quota_limits(uuid) from public, anon, authenticated;
revoke execute on function public.quota_usage(uuid) from public, anon, authenticated;

-- Links: counted by the day they were added. created_at is the server's clock on insert and never changes after,
-- so a client cannot date a link in the past (or move it) to dodge the count. Deleting a link of today frees its
-- slot: the limit bounds what is stored, Supabase's own rate limits bound the traffic.
create or replace function public.enforce_request_quota() returns trigger
language plpgsql security definer set search_path = '' as $$
declare lim int; n int;
begin
  if tg_op = 'UPDATE' then
    new.created_at := old.created_at;
    if new.user_id is not distinct from old.user_id then return new; end if;   -- a status change, a retry: free
  else
    new.created_at := now();
  end if;
  -- one account's inserts one at a time, so that two at once cannot both take the last slot
  perform pg_advisory_xact_lock(hashtext('reelbook quota'), hashtext(new.user_id::text));
  select l.max_requests_per_day into lim from public.quota_limits(new.user_id) l;
  select count(*) into n from public.requests r
    where r.user_id = new.user_id and r.created_at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc';
  if n >= lim then
    raise exception using errcode = 'P0001', message = format('quota: %s links per day', lim),
      hint = 'The count starts again at midnight UTC. For more, ask whoever runs this backend.';
  end if;
  return new;
end $$;

drop trigger if exists requests_quota on public.requests;
create trigger requests_quota before insert or update on public.requests
  for each row execute function public.enforce_request_quota();

-- Sheets: a new slug is refused once the account has its maximum; an upsert of a slug it already has (republish,
-- « Something wrong? » redo) ends as an update and goes through, as does any update that keeps the owner.
create or replace function public.enforce_sheet_quota() returns trigger
language plpgsql security definer set search_path = '' as $$
declare lim int; n int;
begin
  if tg_op = 'UPDATE' and new.user_id is not distinct from old.user_id then return new; end if;
  perform pg_advisory_xact_lock(hashtext('reelbook quota'), hashtext(new.user_id::text));
  if exists (select 1 from public.sheets s where s.user_id = new.user_id and s.slug = new.slug) then return new; end if;
  select l.max_sheets into lim from public.quota_limits(new.user_id) l;
  select count(*) into n from public.sheets s where s.user_id = new.user_id;
  if n >= lim then
    raise exception using errcode = 'P0001', message = format('quota: %s sheets', lim),
      hint = 'Delete sheets you no longer need, or ask whoever runs this backend for more.';
  end if;
  return new;
end $$;

drop trigger if exists sheets_quota on public.sheets;
create trigger sheets_quota before insert or update on public.sheets
  for each row execute function public.enforce_sheet_quota();

-- Photos: a new file (insert) or an overwrite (update, `x-upsert`) is refused once the account's files reach its
-- maximum. The size of the file on its way is not known to the policy, so the last upload under the limit may pass
-- it by one file (at most 5 MB, the bucket's file size limit). One account's checks run one at a time (same lock as
-- the triggers, held to the end of the transaction; volatile, so the total is read after the lock): uploads sent in
-- parallel cannot all read the same total. Raises instead of answering false: the client gets
-- « quota: 200 MB of photos » rather than a bare row level security refusal.
create or replace function public.photo_quota_ok(bucket text) returns boolean
language plpgsql volatile security definer set search_path = '' as $$
declare uid uuid := auth.uid(); lim int; used bigint;
begin
  if bucket is distinct from 'sheets' or uid is null then return true; end if;
  perform pg_advisory_xact_lock(hashtext('reelbook quota'), hashtext(uid::text));
  select l.max_storage_mb into lim from public.quota_limits(uid) l;
  select u.storage_bytes into used from public.quota_usage(uid) u;
  if used >= lim::bigint * 1048576 then
    raise exception using errcode = 'P0001', message = format('quota: %s MB of photos', lim),
      hint = 'Delete sheets you no longer need, or ask whoever runs this backend for more.';
  end if;
  -- the whole project's photos, during a beta (section « Beta locks », below; nothing without its settings row)
  if to_regprocedure('public.beta_upload_ok(uuid)') is not null then perform public.beta_upload_ok(uid); end if;
  return true;
end $$;

revoke execute on function public.photo_quota_ok(text) from public, anon;
grant execute on function public.photo_quota_ok(text) to authenticated;

-- The storage section above creates these two policies without the quota; they are redefined here with it.
drop policy if exists "own sheet files insert" on storage.objects;
drop policy if exists "own sheet files update" on storage.objects;
create policy "own sheet files insert" on storage.objects for insert to authenticated
  with check (bucket_id = 'sheets' and (storage.foldername(name))[1] = auth.uid()::text and public.photo_quota_ok(bucket_id));
create policy "own sheet files update" on storage.objects for update to authenticated
  using (bucket_id = 'sheets' and (storage.foldername(name))[1] = auth.uid()::text)
  with check (bucket_id = 'sheets' and (storage.foldername(name))[1] = auth.uid()::text and public.photo_quota_ok(bucket_id));

-- For the app (Settings) and rb.py: the signed-in account's limits and what it uses now; null when signed out.
create or replace function public.my_quota() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'requests_today', u.requests_today, 'max_requests_per_day', l.max_requests_per_day,
    'sheets', u.sheets, 'max_sheets', l.max_sheets,
    'storage_bytes', u.storage_bytes, 'max_storage_mb', l.max_storage_mb)
  from public.quota_limits(auth.uid()) l, public.quota_usage(auth.uid()) u
  where auth.uid() is not null
$$;

revoke execute on function public.my_quota() from public, anon;
grant execute on function public.my_quota() to authenticated;
revoke execute on function public.enforce_request_quota() from public, anon, authenticated;
revoke execute on function public.enforce_sheet_quota() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Beta locks (L32): what the whole project may hold, on the hosted backend during the beta. OFF until a row of
-- beta_settings exists: without it, sign-ups, links and photos behave exactly as before (an own backend never adds
-- it; the only thing that runs is a delete in the empty waiting list when an email is confirmed). With the row:
--   lock 2  a sign-up is refused when signups_open is false (« beta: closed »), when seats_offset + the accounts
--           reach seats_total (« beta: full »; the offset is counted as taken from the start, inside the total), or
--           when signups_per_day accounts were created today, UTC (« beta: closed today »). An account counts once
--           confirmed, or while its confirmation is pending (created less than an hour ago, Supabase's default link
--           lifetime): sign-ups with addresses nobody confirms hold no seat and no slot of the day for long;
--   lock 3  a new link is refused once the project has max_videos_per_day links today, UTC (« beta: project limit,
--           try tomorrow »), a new or changed photo once the sheets bucket holds max_photos_gb (« beta: project limit
--           of photos »; like the per-account limit, the last uploads may pass it by a file or two);
--   lock 4  kill switches: signups_open, captures_open (new links), uploads_open (photos): « beta: paused » for the
--           last two.
-- Exempt accounts: an account with an account_quotas row whose note starts with « exempt » (the maintainer's) takes
-- no seat, is not counted in the sign-ups of the day, and passes locks 3 and 4; its links and photos still count in
-- the project totals. Give that note BEFORE adding the settings row, or the account takes a seat:
--   insert into public.account_quotas (user_id, note) values ((select id from auth.users where email = '<you>'), 'exempt: maintainer')
--   on conflict (user_id) do update set note = 'exempt: ' || coalesce(public.account_quotas.note, 'maintainer');
-- then turn the locks on (values of the hosted beta), and edit the row in the table editor:
--   insert into public.beta_settings (seats_total, seats_offset, signups_per_day, max_photos_gb, max_videos_per_day)
--   values (50, 14, 10, 10, 300) on conflict (id) do nothing;
-- Deleting the row lifts every lock at once. The locks also refuse accounts added from the dashboard
-- (Authentication › Add user, invites): raise seats_total, or set signups_open, for that.
-- Waiting list: beta_waitlist, filled only through join_waitlist() and only while the beta is full or closed; an
-- account whose email is confirmed deletes the row of that email (an unconfirmed sign-up with someone else's address
-- deletes nothing). Nobody but the project owner reads it (dashboard, SQL editor).
-- Messages: links and photos get them through PostgREST and Storage like the quotas; auth.signUp does not (Supabase
-- Auth answers « Database error saving new user », HTTP 500, to any error of the insert): the app reads
-- beta_seats() before a sign-up.
-- Added after the quotas: re-run this whole file to create it (idempotent, additive: nothing else changes).
-- ---------------------------------------------------------------------------

-- One row at most (id is always true). Not readable by clients: beta_seats() says what the app needs.
create table if not exists public.beta_settings (
  id                 boolean primary key default true check (id),
  seats_total        int not null default 50  check (seats_total >= 0),
  seats_offset       int not null default 0   check (seats_offset >= 0),    -- the hosted beta: 14
  signups_per_day    int not null default 10  check (signups_per_day >= 0),
  max_photos_gb      int not null default 10  check (max_photos_gb >= 0),
  max_videos_per_day int not null default 300 check (max_videos_per_day >= 0),
  signups_open       boolean not null default true,
  captures_open      boolean not null default true,
  uploads_open       boolean not null default true,
  updated_at         timestamptz not null default now()
);

-- RLS on and no policy, and no grant either (a policy filters rows, it does not grant): only the owner reads it.
alter table public.beta_settings enable row level security;
revoke all on public.beta_settings from anon, authenticated;

create or replace function public.beta_settings_touch() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists beta_settings_touch on public.beta_settings;
create trigger beta_settings_touch before update on public.beta_settings
  for each row execute function public.beta_settings_touch();

-- The waiting list (decision 20): first name and email, only to say a seat is free. Deleted at sign-up, once the
-- email is confirmed (trigger below), or on request (by the owner, in the table editor). Not readable nor writable by clients: join_waitlist().
create table if not exists public.beta_waitlist (
  id         bigint generated always as identity primary key,
  first_name text not null check (char_length(first_name) between 1 and 60),
  email      text not null check (char_length(email) <= 254 and email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'),
  lang       text check (lang in ('fr', 'en')),
  consent_at timestamptz not null,
  created_at timestamptz not null default now()
);

create unique index if not exists beta_waitlist_email_key on public.beta_waitlist (lower(email));
create index if not exists beta_waitlist_created_idx on public.beta_waitlist (created_at);

alter table public.beta_waitlist enable row level security;
revoke all on public.beta_waitlist from anon, authenticated;
revoke all on sequence public.beta_waitlist_id_seq from anon, authenticated;

-- Exempt: an account_quotas row whose note starts with « exempt » (any case). Only the owner writes that table.
create or replace function public.beta_exempt(uid uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.account_quotas q where q.user_id = uid and lower(q.note) like 'exempt%')
$$;

-- The accounts that take a seat (created since `since`): confirmed (email or phone), or created less than an hour ago
-- and still waiting for their confirmation; never the exempt ones. A confirmation sent later (« resend ») may let a
-- seat be taken past the total by such an account: the trigger only sees the insert.
create or replace function public.beta_accounts(since timestamptz default '-infinity') returns int
language sql stable security definer set search_path = '' as $$
  select count(*)::int from auth.users u
  where u.created_at >= since
    and (u.email_confirmed_at is not null or u.phone_confirmed_at is not null or u.created_at > now() - interval '1 hour')
    and not exists (select 1 from public.account_quotas q where q.user_id = u.id and lower(q.note) like 'exempt%')
$$;

-- Lock 2. Runs as the owner for Supabase Auth (supabase_auth_admin) at every new account: sign-up, OAuth, invite,
-- dashboard. Sign-ups are checked one at a time (advisory lock, held to the end of the transaction; each statement
-- after it sees the sign-up committed before), so that two at once cannot both take the last seat. A refusal rolls
-- the whole sign-up back: no account is created.
create or replace function public.beta_on_signup() returns trigger
language plpgsql security definer set search_path = '' as $$
declare s public.beta_settings;
begin
  if exists (select 1 from public.beta_settings) then
    perform pg_advisory_xact_lock(hashtext('reelbook beta'), hashtext('signup'));
    select * into s from public.beta_settings b where b.id;
    if not s.signups_open then
      raise exception using errcode = 'P0001', message = 'beta: closed',
        hint = 'Sign-ups are closed for now. Your own Supabase project works without limit.';
    end if;
    if s.seats_offset + public.beta_accounts() >= s.seats_total then
      raise exception using errcode = 'P0001', message = 'beta: full',
        hint = 'Every seat of the beta is taken: join the waiting list, or use your own Supabase project.';
    end if;
    if public.beta_accounts(date_trunc('day', now() at time zone 'utc') at time zone 'utc') >= s.signups_per_day then
      raise exception using errcode = 'P0001', message = 'beta: closed today',
        hint = 'Enough sign-ups for today: the count starts again at midnight UTC.';
    end if;
  end if;
  return new;
end $$;

drop trigger if exists beta_signup on auth.users;
create trigger beta_signup before insert on auth.users
  for each row execute function public.beta_on_signup();

-- The waiting list kept to its promise: deleted when the person signs up, i.e. once the email is confirmed (at the
-- insert when confirmation is off or for OAuth, at the confirmation otherwise, and after a confirmed email change).
-- Not at an unconfirmed sign-up: anybody can type someone else's address. With or without the settings row.
create or replace function public.beta_waitlist_done() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.email is not null and new.email_confirmed_at is not null
     and (tg_op = 'INSERT' or old.email_confirmed_at is null or new.email is distinct from old.email) then
    delete from public.beta_waitlist w where lower(w.email) = lower(new.email);
  end if;
  return null;
end $$;

drop trigger if exists beta_waitlist_done on auth.users;
create trigger beta_waitlist_done after insert or update of email, email_confirmed_at on auth.users
  for each row execute function public.beta_waitlist_done();

-- Locks 3 and 4 for links: a second trigger on requests, next to the per-account one (requests_quota). Only an
-- insert adds a link to the project; every writer is checked (app, add-link function, service role). One at a time.
-- The links of the day are counted as they are added (beta_daily, one row per UTC day), not as the rows still there:
-- deleting links gives no slot of the day back. Exempt accounts are counted and never refused. Counting starts
-- with the settings row; a refused or rolled-back insert is not counted. waitlist: the new rows of the waiting list
-- that day (join_waitlist, below), counted the same way.
create table if not exists public.beta_daily (
  day      date primary key,
  links    int not null default 0,
  waitlist int not null default 0
);

alter table public.beta_daily enable row level security;
revoke all on public.beta_daily from anon, authenticated;

create or replace function public.beta_on_request() returns trigger
language plpgsql security definer set search_path = '' as $$
declare s public.beta_settings; n int; today date := (now() at time zone 'utc')::date;
begin
  if not exists (select 1 from public.beta_settings) then return new; end if;
  perform pg_advisory_xact_lock(hashtext('reelbook beta'), hashtext('links'));
  -- read after the lock: a link that waited for it sees a switch or a limit changed meanwhile
  select * into s from public.beta_settings b where b.id;
  if not found then return new; end if;
  if not public.beta_exempt(new.user_id) then
    if not s.captures_open then
      raise exception using errcode = 'P0001', message = 'beta: paused',
        hint = 'New videos are paused on this backend for now. What you have keeps working.';
    end if;
    select d.links into n from public.beta_daily d where d.day = today;
    if coalesce(n, 0) >= s.max_videos_per_day then
      raise exception using errcode = 'P0001', message = 'beta: project limit, try tomorrow',
        hint = 'The beta takes a set number of videos a day for everyone: the count starts again at midnight UTC.';
    end if;
  end if;
  insert into public.beta_daily as d (day, links) values (today, 1)
    on conflict (day) do update set links = d.links + 1;
  return new;
end $$;

drop trigger if exists requests_beta on public.requests;
create trigger requests_beta before insert on public.requests
  for each row execute function public.beta_on_request();

-- Locks 3 and 4 for photos: called by photo_quota_ok() (the storage insert / update policies, above) after the
-- per-account check. The total of the whole sheets bucket, every account included.
create or replace function public.beta_upload_ok(uid uuid) returns boolean
language plpgsql volatile security definer set search_path = '' as $$
declare s public.beta_settings; used bigint;
begin
  select * into s from public.beta_settings b where b.id;
  if not found or public.beta_exempt(uid) then return true; end if;
  if not s.uploads_open then
    raise exception using errcode = 'P0001', message = 'beta: paused',
      hint = 'New photos are paused on this backend for now. What you have keeps working.';
  end if;
  select coalesce(sum(case when o.metadata->>'size' ~ '^[0-9]+$' then (o.metadata->>'size')::bigint end), 0)::bigint
    into used from storage.objects o where o.bucket_id = 'sheets';
  if used >= s.max_photos_gb::bigint * 1073741824 then
    raise exception using errcode = 'P0001', message = 'beta: project limit of photos',
      hint = 'The beta holds a set amount of photos for everyone. Your own Supabase project works without limit.';
  end if;
  return true;
end $$;

-- For the app, signed in or not: seats taken (offset included) and total, whether a sign-up can take one now
-- (open: signups_open and a seat left; the sign-ups of the day are not in it), and today_left: the sign-ups left
-- today, UTC (signups_per_day minus today's, counted like the seats, never below 0), so the app can say « come back
-- tomorrow » when it is 0. Null without the settings row (the app then shows no counter). Never an email nor an id.
create or replace function public.beta_seats() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('taken', t.taken, 'total', s.seats_total, 'open', s.signups_open and t.taken < s.seats_total,
                            'today_left', greatest(s.signups_per_day - t.today, 0))
  from public.beta_settings s, lateral (select s.seats_offset + public.beta_accounts() as taken,
    public.beta_accounts(date_trunc('day', now() at time zone 'utc') at time zone 'utc') as today) t
  where s.id
$$;

-- The waiting-list form (shown when the beta is full or closed), signed in or not. Refuses without consent, with a
-- bad first name or email, and while a seat can be taken (or without the settings row); 200 new rows a day for the
-- whole project at most, counted as they are added (beta_daily: a row deleted later gives no slot back). A new email
-- and one already listed both get « ok », a listed row is never changed, and the daily cap answers before the lookup
-- (« waitlist: full today » for everybody, listed or not): the answer never tells who is listed.
create or replace function public.join_waitlist(first_name text, email text, lang text, consent boolean) returns text
language plpgsql volatile security definer set search_path = '' as $$
declare
  s public.beta_settings; n int; today date := (now() at time zone 'utc')::date;
  fname text := btrim(coalesce(join_waitlist.first_name, ''));
  mail text := btrim(coalesce(join_waitlist.email, ''));
  lng text := case when lower(join_waitlist.lang) in ('fr', 'en') then lower(join_waitlist.lang) end;
begin
  if join_waitlist.consent is not true then
    raise exception using errcode = 'P0001', message = 'waitlist: consent required';
  end if;
  if char_length(fname) not between 1 and 60 then
    raise exception using errcode = 'P0001', message = 'waitlist: first name';
  end if;
  if char_length(mail) > 254 or mail !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' then
    raise exception using errcode = 'P0001', message = 'waitlist: email';
  end if;
  select * into s from public.beta_settings b where b.id;
  if not found or (s.signups_open and s.seats_offset + public.beta_accounts() < s.seats_total) then
    raise exception using errcode = 'P0001', message = 'waitlist: seats open';
  end if;
  perform pg_advisory_xact_lock(hashtext('reelbook beta'), hashtext('waitlist'));
  select d.waitlist into n from public.beta_daily d where d.day = today;
  if coalesce(n, 0) >= 200 then
    raise exception using errcode = 'P0001', message = 'waitlist: full today',
      hint = 'Too many requests today: try again tomorrow. If you already joined, you are still on the list.';
  end if;
  if not exists (select 1 from public.beta_waitlist w where lower(w.email) = lower(mail)) then
    insert into public.beta_waitlist (first_name, email, lang, consent_at) values (fname, mail, lng, now());
    insert into public.beta_daily as d (day, waitlist) values (today, 1)
      on conflict (day) do update set waitlist = d.waitlist + 1;
  end if;
  return 'ok';
end $$;

-- Internal functions: run by the triggers and policies as their owner, never by a client.
revoke execute on function public.beta_settings_touch() from public, anon, authenticated;
revoke execute on function public.beta_exempt(uuid) from public, anon, authenticated;
revoke execute on function public.beta_accounts(timestamptz) from public, anon, authenticated;
revoke execute on function public.beta_on_signup() from public, anon, authenticated;
revoke execute on function public.beta_waitlist_done() from public, anon, authenticated;
revoke execute on function public.beta_on_request() from public, anon, authenticated;
revoke execute on function public.beta_upload_ok(uuid) from public, anon, authenticated;
-- Public: the seats line and the waiting-list form.
revoke execute on function public.beta_seats() from public;
grant execute on function public.beta_seats() to anon, authenticated;
revoke execute on function public.join_waitlist(text, text, text, boolean) from public;
grant execute on function public.join_waitlist(text, text, text, boolean) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Daily alert (L33): one ntfy notification a day at 08:00 Europe/Zurich, sent by the database itself (pg_cron +
-- pg_net), with the figures of the beta: seats, sign-ups, photos, videos, waiting list. Counts only: never an email
-- nor a first name. Tag « 70% » when a figure reaches 70 % of its limit, priority high from 90 %.
-- The schedule only exists where pg_cron and pg_net are enabled (Dashboard › Database › Extensions), with Vault
-- (supabase_vault, on by default on Supabase) for the topic: without them the block at the end does nothing and the
-- rest of this file runs as before (own backends). Enable them BEFORE running this file, or run it again after.
-- The ntfy topic is a secret (anybody who knows it reads the notifications): it lives in Supabase Vault, named
-- reelbook_ntfy_topic, never in this file nor in a table clients can read. Paste it yourself in the SQL editor:
--   select vault.create_secret('<your topic>', 'reelbook_ntfy_topic');
-- (a topic name; a full https://… URL also works, its last segment is the topic). Without it the job fails at each
-- run with « beta alert: no topic » (Integrations › Cron › the job's runs) and sends nothing.
-- pg_cron runs in UTC (cron.timezone, GMT by default): the job runs at 06:00 and 07:00 UTC and sends once, at the
-- run that is 08:00 in Zurich (summer and winter time). By hand, at any hour: select public.beta_alert();
-- Stop it: select cron.unschedule('reelbook-daily-alert');
-- ---------------------------------------------------------------------------

-- The day's line: { title, message, tags, priority } for ntfy. Sign-ups and videos: today so far (UTC) and all of
-- yesterday (the run is early in the UTC day); waiting list: its size and the rows added yesterday and today
-- (beta_daily.waitlist). Without the settings row: the counts, no limits, no tag (videos: the requests rows).
create or replace function public.beta_alert_message() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  s public.beta_settings;
  midnight timestamptz := date_trunc('day', now() at time zone 'utc') at time zone 'utc';
  today date := (now() at time zone 'utc')::date;
  accounts int := public.beta_accounts();
  signups_today int := public.beta_accounts(midnight);
  signups_yesterday int := public.beta_accounts(midnight - interval '1 day') - public.beta_accounts(midnight);
  photos bigint; videos_today int; videos_yesterday int; listed int; listed_new int; ratio numeric; line text;
begin
  select coalesce(sum(case when o.metadata->>'size' ~ '^[0-9]+$' then (o.metadata->>'size')::bigint end), 0)::bigint
    into photos from storage.objects o where o.bucket_id = 'sheets';
  -- videos: the higher of the links still there (requests) and the links counted as added (beta_daily, only once the
  -- settings row exists; deletes do not lower it), so neither a delete nor the day the row is added hides any. Only
  -- on the day the row is added, links added before it AND links deleted after it can make the figure low.
  select (count(*) filter (where r.created_at >= midnight))::int, (count(*) filter (where r.created_at < midnight))::int
    into videos_today, videos_yesterday from public.requests r where r.created_at >= midnight - interval '1 day';
  select greatest(videos_today, coalesce(sum(d.links) filter (where d.day = today), 0)::int),
         greatest(videos_yesterday, coalesce(sum(d.links) filter (where d.day = today - 1), 0)::int),
         coalesce(sum(d.waitlist), 0)::int
    into videos_today, videos_yesterday, listed_new from public.beta_daily d where d.day >= today - 1;
  select count(*)::int into listed from public.beta_waitlist;
  select * into s from public.beta_settings b where b.id;
  if not found then
    line := format('beta off (no settings row) · accounts %s · sign-ups today %s (yesterday %s) · photos %s GB · videos today %s (yesterday %s) · waiting list %s (+%s since yesterday)',
      accounts, signups_today, signups_yesterday, round(photos / 1073741824.0, 1), videos_today, videos_yesterday, listed, listed_new);
    return jsonb_build_object('title', 'Reelbook beta', 'message', line, 'tags', '[]'::jsonb, 'priority', 3);
  end if;
  -- the highest share of a limit (a limit of 0 is a closure, not a share: left out)
  ratio := greatest((s.seats_offset + accounts)::numeric / nullif(s.seats_total, 0),
                    greatest(signups_today, signups_yesterday)::numeric / nullif(s.signups_per_day, 0),
                    photos::numeric / nullif(s.max_photos_gb::bigint * 1073741824, 0),
                    greatest(videos_today, videos_yesterday)::numeric / nullif(s.max_videos_per_day, 0));
  line := format('seats %s/%s · sign-ups today %s/%s (yesterday %s) · photos %s/%s GB · videos today %s/%s (yesterday %s) · waiting list %s (+%s since yesterday)',
    s.seats_offset + accounts, s.seats_total, signups_today, s.signups_per_day, signups_yesterday,
    round(photos / 1073741824.0, 1), s.max_photos_gb, videos_today, s.max_videos_per_day, videos_yesterday, listed, listed_new);
  return jsonb_build_object('title', 'Reelbook beta', 'message', line,
    'tags', case when ratio >= 0.7 then '["70%"]'::jsonb else '[]'::jsonb end,
    'priority', case when ratio >= 0.9 then 4 else 3 end);
end $$;

-- Sends the day's line to ntfy (pg_net, asynchronous: the answer lands in net._http_response). at_8_only: the
-- scheduled runs, which send only when it is 08:00 in Zurich. Returns the pg_net request id, or null when skipped.
create or replace function public.beta_alert(at_8_only boolean default false) returns bigint
language plpgsql volatile security definer set search_path = '' as $$
declare topic text; server text := 'https://ntfy.sh';
begin
  if at_8_only and extract(hour from now() at time zone 'Europe/Zurich') <> 8 then return null; end if;
  if to_regclass('vault.decrypted_secrets') is null or to_regnamespace('net') is null then
    raise exception using errcode = 'P0001', message = 'beta alert: needs Vault and pg_net';
  end if;
  select btrim(v.decrypted_secret) into topic from vault.decrypted_secrets v
    where v.name = 'reelbook_ntfy_topic' order by v.created_at desc limit 1;
  if coalesce(topic, '') = '' then
    raise exception using errcode = 'P0001', message = 'beta alert: no topic',
      hint = 'Store it once in the SQL editor: select vault.create_secret(''<your topic>'', ''reelbook_ntfy_topic'');';
  end if;
  if topic ~ '^https?://' then   -- a full URL: its server, and its last segment as the topic
    server := regexp_replace(rtrim(topic, '/'), '/[^/]*$', '');
    topic := regexp_replace(rtrim(topic, '/'), '^.*/', '');
  end if;
  return net.http_post(url := server, body := public.beta_alert_message() || jsonb_build_object('topic', topic),
                       headers := '{"Content-Type": "application/json"}'::jsonb);
end $$;

-- Internal: run by the job (as the owner) or by hand in the SQL editor, never by a client.
revoke execute on function public.beta_alert_message() from public, anon, authenticated;
revoke execute on function public.beta_alert(boolean) from public, anon, authenticated;

-- The schedule, only with the three extensions (cron.schedule with an existing name updates that job: re-runs are safe).
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron')
     and exists (select 1 from pg_extension where extname = 'pg_net')
     and exists (select 1 from pg_extension where extname = 'supabase_vault') then
    perform cron.schedule('reelbook-daily-alert', '0 6,7 * * *', 'select public.beta_alert(true)');
  end if;
end $$;

-- Table rights (L44). A new Supabase project no longer grants anything on the tables of `public`: without these lines the
-- app gets `42501 permission denied for table ...` (https://github.com/orgs/supabase/discussions/45329). Each line gives
-- what the app and tools/rb.py use, no more; RLS above still decides which rows. A project that already has wider rights
-- keeps them: a grant only adds, and adds nothing there.
-- Nothing for `anon` (it only calls beta_seats and join_waitlist, granted above), and on purpose no line for beta_settings,
-- beta_waitlist and beta_daily, which their triggers and functions reach as definer. capture_tokens has its own, above.
grant select, insert, update, delete on public.requests to authenticated;
grant select, insert, update, delete on public.sheets to authenticated;
grant select, insert, update, delete on public.notes to authenticated;
grant select, insert, update, delete on public.sessions to authenticated;
grant select, insert, delete on public.user_themes to authenticated;   -- themes are added and removed; only their family is edited (P8 R14, below)
grant select, insert, delete on public.practice_log to authenticated;  -- the log grows; Undo removes the rows just logged (P8 R5)
grant select on public.account_quotas to authenticated;                -- the limits are set by the operator

-- service_role (L42a). A new project gives service_role no table right either. The Edge Functions use it:
-- add-link reads and updates capture_tokens (key lookup, rate-limit window, `select` for the returned row) and inserts
-- into requests (RLS does not apply to service_role; the quota triggers still do). cli-login reaches its table only
-- through the two definer functions below. An older project already has these rights: nothing changes there.
grant select, update on public.capture_tokens to service_role;
grant insert on public.requests to service_role;

-- cli-login limits (L42a; progressive per address since L46). The Edge Function cli-login makes the password grant for
-- `rb.py login` with the service role, which skips Turnstile: so it counts attempts itself, before Auth is asked. Keys
-- are SHA-256 hashes made by the function ('c:' + caller IP, 'a:' + lowercased email): no address or IP is stored.
-- Per caller: 20 attempts per fixed window of 15 minutes, whatever the address.
-- Per address, whatever the caller, a lock that grows: 5 wrong passwords lock the address for 15 minutes; once that
-- lock is over, 5 more lock it for 1 hour; every further 5, for 24 hours. A sign-in that succeeds through the function
-- puts the address back to the first level, and so do 24 hours with no attempt and no lock (its row is dropped).
-- Every attempt is reserved by the gate, atomically (simultaneous calls cannot get more than 5 through a series), and
-- given back by cli_login_release() for every outcome that is not a wrong password, so only failures stay counted.
-- No client reaches the table; only service_role runs the gate and the two functions that settle an attempt.
create table if not exists public.cli_login_limits (
  key          text primary key,
  window_start timestamptz not null,  -- caller: start of its 15-minute window; address: start of its current series
  hits         integer not null,      -- attempts counted in that window or series
  level        integer not null default 0,  -- address: 0 for the first series (15-minute lock), 1 (1 hour), 2 (24 hours)
  locked_until timestamptz,                  -- address: end of the lock that the series' 5th attempt started
  last_hit     timestamptz                   -- address: when its last attempt was reserved
);
alter table public.cli_login_limits enable row level security;
revoke all on public.cli_login_limits from anon, authenticated;

-- A table made before L46 gets the three columns here, once. Its address rows were counted in fixed windows of
-- 15 minutes: a window still open goes on as the address's series (with 5 failures, a lock that ends with the window);
-- an ended window counts nothing more, so its row goes: the next attempt starts a series with a new window_start. Kept
-- with hits at 0, it would keep its old window_start, the series' identifier, and a release still on its way for that
-- window (reserved just before it ended, answered after this upgrade) would then match the new series and lower its
-- count, lifting a lock that 5 newer failures started (Codex, L46 pass 1).
do $$
begin
  if not exists (select 1 from information_schema.columns
                  where table_schema = 'public' and table_name = 'cli_login_limits' and column_name = 'locked_until') then
    alter table public.cli_login_limits
      add column if not exists level integer not null default 0,
      add column if not exists locked_until timestamptz,
      add column if not exists last_hit timestamptz;
    delete from public.cli_login_limits where key like 'a:%' and window_start <= now() - interval '15 minutes';
    update public.cli_login_limits set
        last_hit = window_start,
        locked_until = case when hits >= 5 then window_start + interval '15 minutes' end
      where key like 'a:%';
  end if;
end $$;

-- The caller's count, in fixed windows of 15 minutes.
create or replace function public.cli_login_hit(p_key text)
returns integer language plpgsql security definer set search_path = '' as $$
declare n integer;
begin
  insert into public.cli_login_limits as l (key, window_start, hits) values (p_key, now(), 1)
  on conflict (key) do update set
    window_start = case when l.window_start <= now() - interval '15 minutes' then now() else l.window_start end,
    hits = case when l.window_start <= now() - interval '15 minutes' then 1 else l.hits + 1 end
  returning hits into n;
  return n;
end $$;

-- 'ok:<series>' (the start of the address's series that holds the reservation, UTC, to the microsecond),
-- 'caller:<seconds>' (more than 20 attempts from that caller in its window; the address is not touched) or
-- 'address:<seconds>' (the address is locked; nothing is counted for it, the caller's attempt still is), <seconds> being
-- what is left of the caller's window or of the address's lock. The address's row is read and locked by one upsert (the
-- row lock, held until the end of the call, serializes simultaneous calls): the 5th reservation of a series starts the
-- lock at once, so the calls after it are refused while the 5th still waits for Auth's answer. What is left is counted
-- from clock_timestamp(): a call that waited for the row lock has an older now() and would get a second too many.
create or replace function public.cli_login_gate(p_caller text, p_address text)
returns text language plpgsql security definer set search_path = '' as $$
declare
  ws timestamptz;
  h integer;
  lv integer;
  lu timestamptz;
begin
  if coalesce(p_caller, '') = '' or coalesce(p_address, '') = '' then return 'caller'; end if;
  -- A caller's row a day after its window started; an address's after 24 hours with no attempt and no lock: for an
  -- address, that is the return to the first level.
  delete from public.cli_login_limits
   where greatest(window_start, coalesce(last_hit, window_start), coalesce(locked_until, window_start)) < now() - interval '1 day';
  if public.cli_login_hit('c:' || p_caller) > 20 then
    select window_start into ws from public.cli_login_limits where key = 'c:' || p_caller;
    return 'caller:' || greatest(1, ceil(extract(epoch from ws + interval '15 minutes' - clock_timestamp())))::bigint;
  end if;
  insert into public.cli_login_limits as l (key, window_start, hits) values ('a:' || p_address, now(), 0)
  on conflict (key) do update set hits = l.hits
  returning l.window_start, l.hits, l.level, l.locked_until into ws, h, lv, lu;
  if lu > now() then
    return 'address:' || greatest(1, ceil(extract(epoch from lu - clock_timestamp())))::bigint;
  end if;
  if lu is not null then  -- the lock is over: a new series, one level up
    ws := now(); h := 0; lv := least(lv + 1, 2); lu := null;
  end if;
  h := h + 1;
  if h >= 5 then
    lu := now() + case lv when 0 then interval '15 minutes' when 1 then interval '1 hour' else interval '1 day' end;
  end if;
  update public.cli_login_limits set window_start = ws, hits = h, level = lv, locked_until = lu, last_hit = now()
   where key = 'a:' || p_address;
  return 'ok:' || to_char(ws at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"');
end $$;

-- Gives back the attempt reserved by the gate (unconfirmed email, Auth down or limited, and the right password when
-- cli_login_succeeded() is missing), never below zero, and only in the series the gate reserved it in (p_window, as the
-- gate returned it): a release that comes once that series is over changes nothing, so it cannot lower a newer series'
-- count (Codex pass 2). An attempt given back was not a failure: if it was the series' 5th, the lock it started goes.
create or replace function public.cli_login_release(p_address text, p_window timestamptz)
returns void language plpgsql security definer set search_path = '' as $$
begin
  update public.cli_login_limits
     set hits = greatest(hits - 1, 0), locked_until = case when hits - 1 >= 5 then locked_until end
   where key = 'a:' || coalesce(p_address, '') and window_start = p_window;
end $$;

-- A sign-in that succeeded: the address goes back to the first level with nothing counted, in a new series, so that a
-- release still on its way for the old one changes nothing. Only while the series is the one the gate reserved in.
create or replace function public.cli_login_succeeded(p_address text, p_window timestamptz)
returns void language plpgsql security definer set search_path = '' as $$
begin
  update public.cli_login_limits set window_start = now(), hits = 0, level = 0, locked_until = null
   where key = 'a:' || coalesce(p_address, '') and window_start = p_window;
end $$;
-- Replaced before any deploy (L42a, Codex passes 1 and 2): a stack that ran an earlier draft loses them.
drop function if exists public.cli_login_failed(text);
drop function if exists public.cli_login_release(text);

revoke execute on function public.cli_login_hit(text) from public, anon, authenticated, service_role;
revoke execute on function public.cli_login_gate(text, text) from public, anon, authenticated;
revoke execute on function public.cli_login_release(text, timestamptz) from public, anon, authenticated;
revoke execute on function public.cli_login_succeeded(text, timestamptz) from public, anon, authenticated;
grant execute on function public.cli_login_gate(text, text) to service_role;
grant execute on function public.cli_login_release(text, timestamptz) to service_role;
grant execute on function public.cli_login_succeeded(text, timestamptz) to service_role;

-- ---------------------------------------------------------------------------
-- Session shares (P8 R11): « Send to a training partner ». The sender's app writes one row per shared session; its
-- token is the link `#s-<token>`. The Edge Function `share` (supabase/functions/share, service role) reads it:
--   GET  ?token=  the session's title, its notebook's title, the sender's first name and the number of exercises
--                 (no photo, no exercise list: R12 shows that to people without an account);
--   POST {token}  copies the session, its sheets (the ones the recipient does not already have by the same video
--                 URL) and their photos into the recipient's own account and storage folder.
-- Notes, the practice log and quotas are never read nor copied. The copy counts in the recipient's quotas. One live
-- token per (owner, session): sharing again gives the same link. « Stop sharing » revokes it; a revoked token never
-- opens again (sharing after that makes a new one). A share belongs to its session (sessions.id, which never changes):
-- deleting the session deletes its shares, so an old link never opens a later session that reuses the slug.
-- Added after the cli-login limits: re-run this whole file to create it (idempotent, additive: nothing else changes).
-- A backend without it keeps working: the share row says « Coming soon » and a `#s-` link « can't be opened yet ».
-- The table is what turns the share row on: deploy the function first (`supabase functions deploy share`, with the
-- gateway's JWT check: the caller is signed in, or sends the anon key for GET), then run this section.
-- ---------------------------------------------------------------------------

-- token: 22 URL-safe characters made by the database (the 16 bytes of a random UUID v4, base64url, 122 random bits).
create table if not exists public.session_shares (
  token        text primary key
               default translate(encode(decode(replace(gen_random_uuid()::text, '-', ''), 'hex'), 'base64'), '+/=', '-_')
               check (token ~ '^[A-Za-z0-9_-]{22}$'),
  owner        uuid not null default auth.uid() references auth.users (id) on delete cascade,
  session_slug text not null check (char_length(session_slug) between 1 and 200),
  session_id   uuid references public.sessions (id) on delete cascade, -- set by the guard from (owner, session_slug)
  sender_name  text not null check (char_length(sender_name) between 1 and 40),
  created_at   timestamptz not null default now(),
  revoked_at   timestamptz
);

create unique index if not exists session_shares_one_live on public.session_shares (owner, session_slug)
  where revoked_at is null;

-- A backend that ran the first version of this section (no session_id): the column is added, and a live share made
-- then is revoked, never bound by its slug (the session may be a later one): sharing again makes a new link.
alter table public.session_shares add column if not exists session_id uuid references public.sessions (id) on delete cascade;
create index if not exists session_shares_session_idx on public.session_shares (session_id);
update public.session_shares set revoked_at = now() where session_id is null and session_slug is not null and revoked_at is null;

-- P12: one sheet can be sent too (the sheet's ⋯ › Share). A row holds a session (session_slug, session_id) or one sheet
-- (sheet_slug, sheet_id), never both nor neither. The guard binds sheet_id from (owner, sheet_slug), a sheet of kind
-- 'sheet' only, as it binds session_id; deleting the sheet deletes its shares. One live token per (owner, sheet), as
-- per (owner, session). The link is the same `#s-<token>`; the function tells the two apart by the row.
-- « A live link » for the invitations and the waiting list (R12 section: lock 2, share_invites, join_waitlist with a
-- token) is a session's or a sheet's: not revoked, with session_id or sheet_id.
-- Rows made before (sessions) are unchanged: sheet_slug and sheet_id stay null, their links open as before. A function
-- deployed before this block reads every row as a session's; the app shows the sheet's Share as « Coming soon » until
-- the columns exist.
alter table public.session_shares add column if not exists sheet_slug text check (char_length(sheet_slug) between 1 and 200);
alter table public.session_shares add column if not exists sheet_id uuid references public.sheets (id) on delete cascade;
alter table public.session_shares alter column session_slug drop not null;
alter table public.session_shares drop constraint if exists session_shares_one_kind;
alter table public.session_shares add constraint session_shares_one_kind check (num_nonnulls(session_slug, sheet_slug) = 1);
create unique index if not exists session_shares_one_live_sheet on public.session_shares (owner, sheet_slug)
  where revoked_at is null and sheet_slug is not null;
create index if not exists session_shares_sheet_idx on public.session_shares (sheet_id);

-- The owner shares its own sessions and sheets (P12), reads its own rows and revokes them. Nobody else reads the table
-- (the function reads it with the service role).
alter table public.session_shares enable row level security;
drop policy if exists "own session shares read" on public.session_shares;
drop policy if exists "own session shares insert" on public.session_shares;
drop policy if exists "own session shares revoke" on public.session_shares;
create policy "own session shares read" on public.session_shares for select to authenticated
  using (owner = auth.uid());
create policy "own session shares insert" on public.session_shares for insert to authenticated
  with check (owner = auth.uid()
    and (exists (select 1 from public.sessions s where s.user_id = auth.uid() and s.slug = session_slug)
      or exists (select 1 from public.sheets e where e.user_id = auth.uid() and e.slug = sheet_slug and e.kind = 'sheet')));
create policy "own session shares revoke" on public.session_shares for update to authenticated
  using (owner = auth.uid()) with check (owner = auth.uid());

-- The app writes a share (a session or a sheet, first name) and a revocation; the token, the owner, the ids and the
-- dates are the database's.
revoke all on public.session_shares from anon, authenticated;
grant select on public.session_shares to authenticated;
grant insert (session_slug, sheet_slug, sender_name), update (revoked_at) on public.session_shares to authenticated;

create or replace function public.session_shares_guard() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    new.created_at := now(); new.revoked_at := null; new.sender_name := btrim(new.sender_name);
    new.session_id := null; new.sheet_id := null;
    if new.sheet_slug is not null then
      -- P12: one sheet (never a page of kind 'session'), by its id: the share goes with it (on delete cascade)
      new.sheet_id := (select e.id from public.sheets e where e.user_id = new.owner and e.slug = new.sheet_slug and e.kind = 'sheet');
      if new.sheet_id is null then
        raise exception 'session_shares: no such sheet' using errcode = '23503';
      end if;
    else
      -- the session itself, by its id: the share goes with it (on delete cascade)
      new.session_id := (select s.id from public.sessions s where s.user_id = new.owner and s.slug = new.session_slug);
      if new.session_id is null then
        raise exception 'session_shares: no such session' using errcode = '23503';
      end if;
    end if;
  else
    new.token := old.token; new.owner := old.owner; new.session_slug := old.session_slug; new.session_id := old.session_id;
    new.sheet_slug := old.sheet_slug; new.sheet_id := old.sheet_id;
    new.sender_name := old.sender_name; new.created_at := old.created_at;
    -- revoked once, at the server's time; a revoked token is never live again
    new.revoked_at := case when old.revoked_at is not null then old.revoked_at
                           when new.revoked_at is not null then now() end;
  end if;
  return new;
end $$;

drop trigger if exists session_shares_guard on public.session_shares;
create trigger session_shares_guard before insert or update on public.session_shares
  for each row execute function public.session_shares_guard();
revoke execute on function public.session_shares_guard() from public, anon, authenticated;

-- A copy is marked in the recipient's session: sessions.source->>'share' holds the token it came from, and
-- source->>'share_state' is 'copying' while the function fills it (a reservation), then 'done'. One copy per
-- (recipient, token): a second POST gets the finished copy back, or « still copying » during a reservation.
create unique index if not exists sessions_one_copy_per_share on public.sessions (user_id, (source->>'share'))
  where (source->>'share') is not null;
-- And one copy at a time per recipient: at most one reservation per account. A copy of a second link while one is
-- running answers « still copying a session », so each copy checks the photo quota on a state no other copy is changing
-- (the copies themselves run as service role, past the Storage quota policies). The function deletes a reservation
-- only by its id and while it is still 'copying'.
create unique index if not exists sessions_one_copying on public.sessions (user_id)
  where (source->>'share_state') = 'copying';
-- P12: a link to one sheet makes no session. Its copy is reserved by the same kind of row in sessions (source {share:
-- <token>, share_state: 'copying', share_kind: 'sheet'}, no items: the app hides it), so both indexes above hold for it
-- too: one copy per (recipient, token), and one copy at a time per recipient, sessions and sheets together. Once the
-- sheet is written, its mark is sheets.source->>'share' (the token; source->>'shared_by', the sender's first name)
-- and the reservation is deleted (by id, only while it is one). Opening the link again finds the marked sheet; a sheet
-- the recipient already had (the same exercise) is answered as hers and nothing is written. Nothing new to create.

-- What the function needs to plan a copy, in one call each (service role only).
-- The photos of some sheets of one account: the files under <owner>/<slug>/, with their size.
create or replace function public.share_files(p_owner uuid, p_slugs text[])
returns table (name text, size bigint)
language sql stable security definer set search_path = '' as $$
  select o.name, coalesce(case when o.metadata->>'size' ~ '^[0-9]+$' then (o.metadata->>'size')::bigint end, 0)
  from storage.objects o
  where o.bucket_id = 'sheets' and o.name like p_owner::text || '/%'
    and (storage.foldername(o.name))[2] = any (p_slugs)
  order by o.name
$$;

-- The recipient's side: its sheets (kind 'sheet': a v1 session page, kind 'session', is no exercise the app shows, so
-- it never makes a copy « already yours »; P12, Codex pass 1) with one of these video URLs (the function keeps those
-- that are the same exercise), the slugs in use (every kind: a v1 page's slug is still taken) that start like these stems (a copy takes a free one; a stem is the slug cut as the function cuts
-- it for a « -n » suffix):
--   taken      sheet slugs: its sheets, folders of its storage, and the notes of deleted sheets (a note is keyed by
--              the sheet slug: an old note never lands on a copied sheet);
--   ses_taken  session slugs: its sessions, and the notes kept by deleted sessions (« session/<slug> », as the
--              app's takenSlugs). Only the keys of notes are read, never their text.
-- and the room left under its quotas (section « Quotas per account ») and the beta lock on new photos (section
-- « Beta locks »).
drop function if exists public.share_recipient(uuid, text[], text[]); -- the first version of this section
create or replace function public.share_recipient(p_uid uuid, p_urls text[], p_stems text[], p_ses_stem text) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare have jsonb; taken jsonb; ses_taken jsonb; room jsonb; lock_msg text; lock_hint text; ses_pat text;
begin
  select coalesce(jsonb_agg(jsonb_build_object('url', s.source->>'url', 'slug', s.slug, 'title', s.title) order by s.slug), '[]'::jsonb)
    into have from public.sheets s where s.user_id = p_uid and s.kind = 'sheet' and s.source->>'url' = any (p_urls);
  with b as (select replace(replace(replace(x, '\', '\\'), '%', '\%'), '_', '\_') || '%' as pat from unnest(p_stems) x),
       used as (
         select s.slug from public.sheets s, b where s.user_id = p_uid and s.slug like b.pat
         union
         select (storage.foldername(o.name))[2] from storage.objects o, b
          where o.bucket_id = 'sheets' and o.name like p_uid::text || '/%' and (storage.foldername(o.name))[2] like b.pat
         union
         select n.slug from public.notes n, b where n.user_id = p_uid and n.slug not like 'session/%' and n.slug like b.pat)
  select coalesce(jsonb_agg(slug order by slug), '[]'::jsonb) into taken from used;
  ses_pat := replace(replace(replace(coalesce(p_ses_stem, ''), '\', '\\'), '%', '\%'), '_', '\_') || '%';
  with used as (
         select s.slug from public.sessions s where s.user_id = p_uid and s.slug like ses_pat
         union
         select split_part(n.slug, '/', 2) from public.notes n
          where n.user_id = p_uid and n.slug ~ '^session/[^/]+(/[1-9][0-9]*)?$' and split_part(n.slug, '/', 2) like ses_pat)
  select coalesce(jsonb_agg(slug order by slug), '[]'::jsonb) into ses_taken from used where coalesce(p_ses_stem, '') <> '';
  select jsonb_build_object('storage_bytes', u.storage_bytes, 'max_storage_mb', l.max_storage_mb,
                            'sheets', u.sheets, 'max_sheets', l.max_sheets)
    into room from public.quota_limits(p_uid) l, public.quota_usage(p_uid) u;
  begin
    perform public.beta_upload_ok(p_uid);
  exception when sqlstate 'P0001' then
    get stacked diagnostics lock_msg = message_text, lock_hint = pg_exception_hint;
  end;
  return jsonb_build_object('have', have, 'taken', taken, 'ses_taken', ses_taken, 'room', room,
                            'photo_lock', case when lock_msg is not null then jsonb_build_object('message', lock_msg, 'hint', lock_hint) end);
end $$;

revoke execute on function public.share_files(uuid, text[]) from public, anon, authenticated;
revoke execute on function public.share_recipient(uuid, text[], text[], text) from public, anon, authenticated;
grant execute on function public.share_files(uuid, text[]) to service_role;
grant execute on function public.share_recipient(uuid, text[], text[], text) to service_role;

-- service_role, for the function: it reads the share, the sender's session, sheets and notebook, and writes the
-- recipient's copy (a sheet or session it could not finish is deleted again; a finished one gets share_state 'done').
-- RLS does not apply to service_role;
-- the sheet quota trigger still does. Storage is reached through the Storage API (copy, remove), as service role.
grant select on public.session_shares to service_role;
grant select, insert, update, delete on public.sessions to service_role;
grant select, insert, delete on public.sheets to service_role;
grant select, insert on public.user_themes to service_role;

-- ---------------------------------------------------------------------------
-- Technique family (P8 R14): two kinds of practice, two rewards. A notebook is « repetition » (the rhythm: « 3rd
-- session this week ») or « technique » (learning a move: each sheet has a level, Learning → Getting it → Got it, and
-- the notebook shows « 4 of 9 learned »). user_themes.family is the account's choice (Notebook ⋯ › Kind of practice);
-- null means the default: app/config.js gives each built-in notebook its family, a custom notebook is repetition.
-- notes.level is the level of one sheet, on the per-sheet notes row of the user (a row with an empty body when the
-- sheet has no note); null until the sheet is practised. Written by the app only.
-- Added after the session shares: re-run this whole file to create it (idempotent, additive: nothing else changes).
-- A backend without it keeps working: the app hides the levels and treats every notebook as repetition.
-- ---------------------------------------------------------------------------

alter table public.user_themes add column if not exists family text;
alter table public.user_themes drop constraint if exists user_themes_family_check;
alter table public.user_themes add constraint user_themes_family_check
  check (family in ('repetition','technique'));

alter table public.notes add column if not exists level text;
alter table public.notes drop constraint if exists notes_level_check;
alter table public.notes add constraint notes_level_check
  check (level in ('learning','getting','got'));

-- The family is the only column of user_themes the app edits (RLS « own themes » already covers update).
grant update (family) on public.user_themes to authenticated;

-- A level saved on a sheet is not an edit of its note: « Saved <date> » under the note keeps the note's own date.
-- The app's note save sets body (and slug); a level save sets level (and slug) only.
drop trigger if exists notes_touch on public.notes;
create trigger notes_touch before update of body on public.notes
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------------
-- Invitations (P8 R12): a share link (session_shares, above) is also an invitation. While the beta locks are on (a
-- beta_settings row), each account's links together admit at most 2 accounts past a full
-- beta, outside the seats:
--   - the app signs up with options.data.invite = <token> (raw_user_meta_data->>'invite'). When every seat is taken,
--     lock 2 lets the account in if the token is live and its owner has an invite left, and records it in
--     share_admissions. Lock 2's other refusals stay: sign-ups closed (« beta: closed ») and the sign-ups of the day
--     (« beta: closed today », admitted accounts counted in them). Locks 3 and 4 apply to the account as to any other;
--   - an admitted account takes no seat: beta_accounts() leaves it out, as it leaves out the exempt ones;
--   - an invite is held like a seat: by an admitted account confirmed, or created less than an hour ago;
--   - with no invite left and the beta full, the link's page offers the waiting list, which keeps the token
--     (beta_waitlist.share_token, a live link, on a row that has none yet). When that email is confirmed, the token
--     moves to share_pending; the app reads it (pending_share_invite) and shows « <sender> sent you a session », where
--     the person chooses to add it (anybody can type someone else's address in the form: nothing is copied unasked).
--     The token stays in share_pending until the app acknowledges it (ack_share_invite), once that sheet has been
--     shown or the link refused for good: an answer lost on the way, or a failure, offers it again at the next start.
-- This section redefines four functions of the beta section (beta_accounts, beta_on_signup, beta_seats,
-- beta_waitlist_done), which the file creates first: re-run the whole file, never the beta section alone after it.
-- Current accounts: nothing changes. share_admissions starts empty, so the seats and the sign-ups of the day count
-- what they counted; a sign-up without an invite, or with seats left, goes through lock 2 as before; join_waitlist
-- with four arguments is untouched (the new one, five arguments, calls it).
-- Added after the session shares: re-run this whole file to create it (idempotent, additive: nothing else changes).
-- A backend without it keeps working: the link's page shows no invite line, the sign-up sends the token for nothing
-- (lock 2 ignores it), the waiting list is joined without the token, and Settings shows no « Invites left ».
-- ---------------------------------------------------------------------------

-- One row per admitted account: who admitted it (the link's owner) and through which link. The account's own row
-- comes from lock 2, before auth.users has the account: the reference to it is checked at the end of the transaction.
create table if not exists public.share_admissions (
  account uuid primary key references auth.users (id) on delete cascade deferrable initially deferred,
  owner   uuid not null references auth.users (id) on delete cascade,
  token   text not null check (token ~ '^[A-Za-z0-9_-]{22}$'),
  at      timestamptz not null default now()
);
create index if not exists share_admissions_owner_idx on public.share_admissions (owner);

alter table public.share_admissions enable row level security;
revoke all on public.share_admissions from anon, authenticated;

-- The waiting list keeps the link it was joined from (null: joined from the landing, or the link was not live).
alter table public.beta_waitlist add column if not exists share_token text check (share_token ~ '^[A-Za-z0-9_-]{22}$');

-- A token kept by the waiting list, waiting for its account's visit to the app (pending_share_invite), until the app
-- acknowledges it (ack_share_invite).
create table if not exists public.share_pending (
  account uuid primary key references auth.users (id) on delete cascade,
  token   text not null check (token ~ '^[A-Za-z0-9_-]{22}$'),
  at      timestamptz not null default now()
);

alter table public.share_pending enable row level security;
revoke all on public.share_pending from anon, authenticated;

-- The invites one account's links hold now: its admitted accounts, confirmed or created less than an hour ago (like a
-- seat: an address nobody confirms gives the invite back after an hour; a confirmation sent later counts it again).
create or replace function public.share_invites_used(uid uuid) returns int
language sql stable security definer set search_path = '' as $$
  select count(*)::int from public.share_admissions a join auth.users u on u.id = a.account
  where a.owner = uid
    and (u.email_confirmed_at is not null or u.phone_confirmed_at is not null or u.created_at > now() - interval '1 hour')
$$;

-- The accounts created since `since`, counted like the seats (confirmed, or pending for an hour; never the exempt
-- ones), admitted accounts included: the sign-ups of the day.
create or replace function public.beta_signups(since timestamptz) returns int
language sql stable security definer set search_path = '' as $$
  select count(*)::int from auth.users u
  where u.created_at >= since
    and (u.email_confirmed_at is not null or u.phone_confirmed_at is not null or u.created_at > now() - interval '1 hour')
    and not exists (select 1 from public.account_quotas q where q.user_id = u.id and lower(q.note) like 'exempt%')
$$;

-- Redefined (beta section): the accounts that take a seat leave out the admitted ones too.
create or replace function public.beta_accounts(since timestamptz default '-infinity') returns int
language sql stable security definer set search_path = '' as $$
  select count(*)::int from auth.users u
  where u.created_at >= since
    and (u.email_confirmed_at is not null or u.phone_confirmed_at is not null or u.created_at > now() - interval '1 hour')
    and not exists (select 1 from public.account_quotas q where q.user_id = u.id and lower(q.note) like 'exempt%')
    and not exists (select 1 from public.share_admissions a where a.account = u.id)
$$;

-- Redefined (beta section): lock 2 with the invitation. Same lock, same order and same messages; only « beta: full »
-- lets through a sign-up whose invite is a live link with an invite left, and records the admission (rolled back
-- with the sign-up if a later check refuses it). The sign-ups of the day count admitted accounts (beta_signups).
create or replace function public.beta_on_signup() returns trigger
language plpgsql security definer set search_path = '' as $$
declare s public.beta_settings; tok text; host uuid;
begin
  if exists (select 1 from public.beta_settings) then
    perform pg_advisory_xact_lock(hashtext('reelbook beta'), hashtext('signup'));
    select * into s from public.beta_settings b where b.id;
    if not s.signups_open then
      raise exception using errcode = 'P0001', message = 'beta: closed',
        hint = 'Sign-ups are closed for now. Your own Supabase project works without limit.';
    end if;
    if s.seats_offset + public.beta_accounts() >= s.seats_total then
      tok := new.raw_user_meta_data->>'invite';
      if tok ~ '^[A-Za-z0-9_-]{22}$' then
        select sh.owner into host from public.session_shares sh
        where sh.token = tok and sh.revoked_at is null and (sh.session_id is not null or sh.sheet_id is not null);
      end if;
      -- one account's admissions are counted under the sign-up lock: two at once cannot both take its last invite
      if host is null or host = new.id or public.share_invites_used(host) >= 2 then
        raise exception using errcode = 'P0001', message = 'beta: full',
          hint = 'Every seat of the beta is taken: join the waiting list, or use your own Supabase project.';
      end if;
      insert into public.share_admissions (account, owner, token) values (new.id, host, tok);
    end if;
    if public.beta_signups(date_trunc('day', now() at time zone 'utc') at time zone 'utc') >= s.signups_per_day then
      raise exception using errcode = 'P0001', message = 'beta: closed today',
        hint = 'Enough sign-ups for today: the count starts again at midnight UTC.';
    end if;
  end if;
  return new;
end $$;

-- Redefined (beta section): today_left counts admitted accounts, as lock 2 does. The rest is unchanged.
create or replace function public.beta_seats() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('taken', t.taken, 'total', s.seats_total, 'open', s.signups_open and t.taken < s.seats_total,
                            'today_left', greatest(s.signups_per_day - t.today, 0))
  from public.beta_settings s, lateral (select s.seats_offset + public.beta_accounts() as taken,
    public.beta_signups(date_trunc('day', now() at time zone 'utc') at time zone 'utc') as today) t
  where s.id
$$;

-- Redefined (beta section): before the waiting-list row of a confirmed email is deleted, the link it kept moves to
-- share_pending for that account. The rest is unchanged.
create or replace function public.beta_waitlist_done() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.email is not null and new.email_confirmed_at is not null
     and (tg_op = 'INSERT' or old.email_confirmed_at is null or new.email is distinct from old.email) then
    insert into public.share_pending (account, token)
      select new.id, w.share_token from public.beta_waitlist w
      where lower(w.email) = lower(new.email) and w.share_token is not null
      order by w.id limit 1
      on conflict (account) do nothing;
    delete from public.beta_waitlist w where lower(w.email) = lower(new.email);
  end if;
  return null;
end $$;

-- The link's page, signed in or not: the invites its owner has left ({left}), or null when the link is not live or
-- the beta locks are off (no settings row: nobody needs an invite). Never who was admitted.
create or replace function public.share_invites(p_token text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('left', greatest(2 - public.share_invites_used(sh.owner), 0))
  from public.session_shares sh, public.beta_settings b
  where b.id and sh.token = p_token and sh.revoked_at is null and (sh.session_id is not null or sh.sheet_id is not null)
$$;

-- Settings › Reelbook: the signed-in account's invites ({left, total}); null when signed out or the locks are off.
create or replace function public.my_invites() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('left', greatest(2 - public.share_invites_used(auth.uid()), 0), 'total', 2)
  from public.beta_settings b
  where b.id and auth.uid() is not null
$$;

-- The waiting-list form of a link's page: join_waitlist (four arguments, unchanged: same checks, same answers), and
-- the row keeps the token when the link is live and the row has none yet: a new row, or an address listed before (by
-- the landing, or before R12) that now comes through a link. A listed row is otherwise never changed, as before: its
-- first name, language, consent date, and a token it already keeps (the first link wins) stay as they are. The
-- waiting-list lock is taken first, so the read of the list and the insert see the same list.
create or replace function public.join_waitlist(first_name text, email text, lang text, consent boolean, share_token text)
returns text
language plpgsql volatile security definer set search_path = '' as $$
declare
  mail text := btrim(coalesce(join_waitlist.email, ''));
  tok text := join_waitlist.share_token;
  r text;
begin
  perform pg_advisory_xact_lock(hashtext('reelbook beta'), hashtext('waitlist'));
  r := public.join_waitlist(join_waitlist.first_name, join_waitlist.email, join_waitlist.lang, join_waitlist.consent);
  if tok ~ '^[A-Za-z0-9_-]{22}$'
     and exists (select 1 from public.session_shares sh where sh.token = tok and sh.revoked_at is null and (sh.session_id is not null or sh.sheet_id is not null)) then
    update public.beta_waitlist w set share_token = tok where lower(w.email) = lower(mail) and w.share_token is null;
  end if;
  return r;
end $$;

-- The signed-in account's token kept by the waiting list (null when there is none). Read only: it stays until
-- ack_share_invite, so an answer lost on the way, or a sheet that could not open, is offered again.
-- (take_share_invite, its destructive first version in this PR, was never pushed: nothing to drop.)
create or replace function public.pending_share_invite() returns text
language sql stable security definer set search_path = '' as $$
  select p.token from public.share_pending p where p.account = auth.uid()
$$;

-- The app has shown « <sender> sent you a session » for that token, or the link is refused for good (revoked, or the
-- account's own): the pending token goes. Only that token, and only the signed-in account's (true when it went).
create or replace function public.ack_share_invite(p_token text) returns boolean
language plpgsql volatile security definer set search_path = '' as $$
begin
  delete from public.share_pending p where p.account = auth.uid() and p.token = p_token;
  return found;
end $$;

-- Internal: run by lock 2 and the functions above as their owner.
revoke execute on function public.share_invites_used(uuid) from public, anon, authenticated;
revoke execute on function public.beta_signups(timestamptz) from public, anon, authenticated;
revoke execute on function public.beta_accounts(timestamptz) from public, anon, authenticated;
revoke execute on function public.beta_on_signup() from public, anon, authenticated;
revoke execute on function public.beta_waitlist_done() from public, anon, authenticated;
-- Public: the link's page and its waiting-list form; signed in: Settings and the token kept by the waiting list.
revoke execute on function public.beta_seats() from public;
grant execute on function public.beta_seats() to anon, authenticated;
revoke execute on function public.share_invites(text) from public;
grant execute on function public.share_invites(text) to anon, authenticated;
revoke execute on function public.join_waitlist(text, text, text, boolean, text) from public;
grant execute on function public.join_waitlist(text, text, text, boolean, text) to anon, authenticated;
revoke execute on function public.my_invites() from public, anon;
grant execute on function public.my_invites() to authenticated;
revoke execute on function public.pending_share_invite() from public, anon;
grant execute on function public.pending_share_invite() to authenticated;
revoke execute on function public.ack_share_invite(text) from public, anon;
grant execute on function public.ack_share_invite(text) to authenticated;

-- ---------------------------------------------------------------------------
-- Attribution (P8 R13): which shares bring people in, counted rather than estimated. No third-party analytics, no
-- cookie; the origin is one short code or a share token, never a name or an email.
--   - The origin of a sign-up is user_metadata.ref (raw_user_meta_data->>'ref'), sent by the app at sign-up: the share
--     token when the person came through a link (R11, R12), else the ?r=<code> of the address the app was opened with
--     (codes: [a-z0-9-]{1,32}; the app's own shares add r=text, r=story and r=app). The app checks the form; the counts
--     below count only a ref of that form (a user can edit their own metadata later: a count, never a lock).
--   - The waiting list keeps the same origin (beta_waitlist.ref): join_waitlist with six arguments takes a ref code,
--     and the five-argument form (a link's page) now keeps its token as the ref too. A listed row gets a ref only when it
--     has none (the first origin wins), as R12 does for the token; nothing else of a listed row changes.
--   - The daily ntfy line (beta_alert_message, redefined here) gains « via shares: n » (the sign-ups of yesterday and
--     today so far, the window of its sign-up figures, whose ref has that form) and « via invites: n » (the accounts
--     R12's invitations admitted past a full beta, which the seats leave out), each only when n > 0. Its sign-up
--     figures now count the admitted accounts, as lock 2 does (beta_signups). Counts only.
--   By hand, which origins brought whom (counts, in the SQL editor):
--     select raw_user_meta_data->>'ref' as ref, count(*) from auth.users group by 1 order by 2 desc;
--     select ref, count(*) from public.beta_waitlist group by 1 order by 2 desc;
-- This section redefines join_waitlist (five arguments, R12's) and beta_alert_message (L33's): re-run the whole file.
-- Current accounts and waiting-list rows: nothing changes (their ref is null; they are counted as before, under no
-- origin). An app without this section's calls joins as before; a backend without this section ignores the ref sent
-- at sign-up (it stays in the account's metadata), and the app falls back to the five- or four-argument join_waitlist.
-- Added after the invitations: re-run this whole file to create it (idempotent, additive: nothing else changes).
-- ---------------------------------------------------------------------------

-- The origin of a waiting-list row: a ?r= code or a share token (null: none known, or a row from before).
alter table public.beta_waitlist add column if not exists ref text
  check (ref ~ '^([a-z0-9-]{1,32}|[A-Za-z0-9_-]{22})$');

-- The accounts created since `since` whose origin is a ?r= code or a share token, counted like the sign-ups (confirmed,
-- or pending for an hour; never the exempt ones; admitted accounts included). Reads the ref only.
create or replace function public.beta_signups_ref(since timestamptz) returns int
language sql stable security definer set search_path = '' as $$
  select count(*)::int from auth.users u
  where u.created_at >= since
    and u.raw_user_meta_data->>'ref' ~ '^([a-z0-9-]{1,32}|[A-Za-z0-9_-]{22})$'
    and (u.email_confirmed_at is not null or u.phone_confirmed_at is not null or u.created_at > now() - interval '1 hour')
    and not exists (select 1 from public.account_quotas q where q.user_id = u.id and lower(q.note) like 'exempt%')
$$;

-- Redefined (R12): a link's waiting-list form, as before (same checks, same answers, the token kept when the link is
-- live and the row has none), and the row's origin is that token when the row has none yet (live or not: it is where
-- the person came from).
create or replace function public.join_waitlist(first_name text, email text, lang text, consent boolean, share_token text)
returns text
language plpgsql volatile security definer set search_path = '' as $$
declare
  mail text := btrim(coalesce(join_waitlist.email, ''));
  tok text := join_waitlist.share_token;
  r text;
begin
  perform pg_advisory_xact_lock(hashtext('reelbook beta'), hashtext('waitlist'));
  r := public.join_waitlist(join_waitlist.first_name, join_waitlist.email, join_waitlist.lang, join_waitlist.consent);
  if tok ~ '^[A-Za-z0-9_-]{22}$' then
    if exists (select 1 from public.session_shares sh where sh.token = tok and sh.revoked_at is null and (sh.session_id is not null or sh.sheet_id is not null)) then
      update public.beta_waitlist w set share_token = tok where lower(w.email) = lower(mail) and w.share_token is null;
    end if;
    update public.beta_waitlist w set ref = tok where lower(w.email) = lower(mail) and w.ref is null;
  end if;
  return r;
end $$;

-- The waiting-list form with the origin: join_waitlist with five arguments (all its checks and answers), then the
-- ref code on the row when it has none yet (a token, given as share_token, already set it). A ref that is not a code
-- is ignored, never an error: the form answers the same.
create or replace function public.join_waitlist(first_name text, email text, lang text, consent boolean, share_token text, ref text)
returns text
language plpgsql volatile security definer set search_path = '' as $$
declare
  mail text := btrim(coalesce(join_waitlist.email, ''));
  code text := join_waitlist.ref;
  r text;
begin
  perform pg_advisory_xact_lock(hashtext('reelbook beta'), hashtext('waitlist'));
  r := public.join_waitlist(join_waitlist.first_name, join_waitlist.email, join_waitlist.lang, join_waitlist.consent,
                            join_waitlist.share_token);
  if code ~ '^[a-z0-9-]{1,32}$' then
    update public.beta_waitlist w set ref = code where lower(w.email) = lower(mail) and w.ref is null;
  end if;
  return r;
end $$;

-- Redefined (L33): the day's line. Seats as before (admitted accounts take none); « via invites: n » the admitted
-- accounts that hold an invite (beta_signups minus beta_accounts); the sign-up figures with them (beta_signups, as
-- lock 2 counts the day); « via shares: n » those of yesterday and today with an origin. Each new figure only when
-- above 0. Everything else unchanged.
create or replace function public.beta_alert_message() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  s public.beta_settings;
  midnight timestamptz := date_trunc('day', now() at time zone 'utc') at time zone 'utc';
  today date := (now() at time zone 'utc')::date;
  accounts int := public.beta_accounts();
  invited int := public.beta_signups('-infinity') - public.beta_accounts();
  signups_today int := public.beta_signups(midnight);
  signups_yesterday int := public.beta_signups(midnight - interval '1 day') - public.beta_signups(midnight);
  shared int := public.beta_signups_ref(midnight - interval '1 day');
  via_shares text := case when shared > 0 then format(' · via shares: %s', shared) else '' end;
  via_invites text := case when invited > 0 then format(' · via invites: %s', invited) else '' end;
  photos bigint; videos_today int; videos_yesterday int; listed int; listed_new int; ratio numeric; line text;
begin
  select coalesce(sum(case when o.metadata->>'size' ~ '^[0-9]+$' then (o.metadata->>'size')::bigint end), 0)::bigint
    into photos from storage.objects o where o.bucket_id = 'sheets';
  -- videos: as in L33's version (the higher of the requests rows and beta_daily)
  select (count(*) filter (where r.created_at >= midnight))::int, (count(*) filter (where r.created_at < midnight))::int
    into videos_today, videos_yesterday from public.requests r where r.created_at >= midnight - interval '1 day';
  select greatest(videos_today, coalesce(sum(d.links) filter (where d.day = today), 0)::int),
         greatest(videos_yesterday, coalesce(sum(d.links) filter (where d.day = today - 1), 0)::int),
         coalesce(sum(d.waitlist), 0)::int
    into videos_today, videos_yesterday, listed_new from public.beta_daily d where d.day >= today - 1;
  select count(*)::int into listed from public.beta_waitlist;
  select * into s from public.beta_settings b where b.id;
  if not found then
    line := format('beta off (no settings row) · accounts %s · sign-ups today %s (yesterday %s)%s · photos %s GB · videos today %s (yesterday %s) · waiting list %s (+%s since yesterday)',
      accounts + invited, signups_today, signups_yesterday, via_shares, round(photos / 1073741824.0, 1), videos_today, videos_yesterday, listed, listed_new);
    return jsonb_build_object('title', 'Reelbook beta', 'message', line, 'tags', '[]'::jsonb, 'priority', 3);
  end if;
  -- the highest share of a limit (a limit of 0 is a closure, not a share: left out)
  ratio := greatest((s.seats_offset + accounts)::numeric / nullif(s.seats_total, 0),
                    greatest(signups_today, signups_yesterday)::numeric / nullif(s.signups_per_day, 0),
                    photos::numeric / nullif(s.max_photos_gb::bigint * 1073741824, 0),
                    greatest(videos_today, videos_yesterday)::numeric / nullif(s.max_videos_per_day, 0));
  line := format('seats %s/%s%s · sign-ups today %s/%s (yesterday %s)%s · photos %s/%s GB · videos today %s/%s (yesterday %s) · waiting list %s (+%s since yesterday)',
    s.seats_offset + accounts, s.seats_total, via_invites, signups_today, s.signups_per_day, signups_yesterday, via_shares,
    round(photos / 1073741824.0, 1), s.max_photos_gb, videos_today, s.max_videos_per_day, videos_yesterday, listed, listed_new);
  return jsonb_build_object('title', 'Reelbook beta', 'message', line,
    'tags', case when ratio >= 0.7 then '["70%"]'::jsonb else '[]'::jsonb end,
    'priority', case when ratio >= 0.9 then 4 else 3 end);
end $$;

-- Internal: the alert and its count, never a client.
revoke execute on function public.beta_signups_ref(timestamptz) from public, anon, authenticated;
revoke execute on function public.beta_alert_message() from public, anon, authenticated;
-- Public: the waiting-list forms (the landing, #setup, a link's page).
revoke execute on function public.join_waitlist(text, text, text, boolean, text) from public;
grant execute on function public.join_waitlist(text, text, text, boolean, text) to anon, authenticated;
revoke execute on function public.join_waitlist(text, text, text, boolean, text, text) from public;
grant execute on function public.join_waitlist(text, text, text, boolean, text, text) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Glossary (P11 G1): the notebook explains its own words. One row per entry of a notebook of an account: a word in
-- one sense, its definition, the exact strings to underline (forms) and, per sheet, the place to underline (a verbatim
-- quote of the sheet's text). Contract: docs/audit-design/P11-glossary.md › Data contract.
--   - Written by tools/rb.py signed in as the account (`rb.py glossary put`, run by the glossary pass): it inserts an
--     entry, or adds sheets to one that exists; it never deletes a row.
--   - Read only by the app (underlines in a sheet, the definition, the notebook's Glossary page): the app never writes
--     here, the reader can neither remove, edit nor add a word.
--   - theme is user_themes.id, a slug of sheets or photo is sheets.slug: no foreign key on purpose. A slug that no
--     longer exists is ignored by every reader; nothing cascades from sheets. Deleting the account deletes its rows.
-- Added after the attribution: re-run this whole file to create it (idempotent, additive: nothing else changes).
-- Current accounts: nothing changes, the table is new and empty until a pass writes to it.
-- A backend without it keeps working: the app shows no glossary and no error, `rb.py glossary get` prints an empty one.
-- ---------------------------------------------------------------------------

-- The glossary's key (P10 S1b, made before the table's index uses it). An entry's identity is rb.py's _glossary_key:
-- term and sense trimmed, case ignored.
-- The key is Python's whatever the database's collation (Codex 3228, 2938 on #161: under "C", lower() leaves « É » or
-- « Č » as they are): the whitespace of Python's strip() trimmed (p10_gl_clean), then the lower case of ICU's root
-- locale (collation « und-x-icu », made by initdb in every PostgreSQL built with ICU, as the hosted one; checked on a
-- standard PostgreSQL 15.18 and on the bench's 19, both under a "C" database), which is Python's str.lower() (final
-- « Σ » and « İ » included). Fallback, for a server built without ICU only: lower() under the database's collation
-- after the accented capitals of French and its neighbours, with a warning (other capitals, « Č »…, then compare as
-- written under "C"; once ICU is there, re-run this file, then `reindex index public.glossary_words_one_entry_key`).

-- A string trimmed of its whitespace (Python's strip(): str.isspace, the no-break spaces of French text included),
-- null when nothing is left (rb.py: (v or "").strip() or None).
create or replace function public.p10_gl_clean(x text) returns text
language sql immutable security definer set search_path = '' as $$
  select nullif(regexp_replace(coalesce(x, ''),
           '^[\s\u001c-\u001f\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\s\u001c-\u001f\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$',
           '', 'g'), '')
$$;

-- Lower case by Unicode's rules, whatever the database's collation (see above).
do $$
begin
  if exists (select 1 from pg_catalog.pg_collation where collname = 'und-x-icu' and collprovider = 'i') then
    execute $f$create or replace function public.p10_gl_lower(x text) returns text
      language sql immutable security definer set search_path = '' as $b$ select lower(x collate pg_catalog."und-x-icu") $b$ $f$;
  else
    execute $f$create or replace function public.p10_gl_lower(x text) returns text
      language sql immutable security definer set search_path = '' as $b$
      select lower(translate(x, 'ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÑÒÓÔÕÖØŒÙÚÛÜÝŸ', 'àáâãäåæçèéêëìíîïñòóôõöøœùúûüýÿ')) $b$ $f$;
    raise warning 'reelbook: this PostgreSQL has no ICU collation (und-x-icu): the glossary compares words with lower() under the database''s collation, accented capitals of French only';
  end if;
end $$;

-- An entry's term or sense as rb.py's _glossary_key compares it: trimmed, in lower case ('' for none).
create or replace function public.p10_gl_key(x text) returns text
language sql immutable security definer set search_path = '' as $$
  select public.p10_gl_lower(coalesce(public.p10_gl_clean(x), ''))
$$;

-- Run by the index below on every write of glossary_words, so by the roles that write the table (an older `rb.py`
-- writes it itself); pure functions, nothing else in them.
revoke execute on function public.p10_gl_clean(text) from public, anon;
revoke execute on function public.p10_gl_lower(text) from public, anon;
revoke execute on function public.p10_gl_key(text) from public, anon;
grant execute on function public.p10_gl_clean(text) to authenticated, service_role;
grant execute on function public.p10_gl_lower(text) to authenticated, service_role;
grant execute on function public.p10_gl_key(text) to authenticated, service_role;

create table if not exists public.glossary_words (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid() references auth.users (id) on delete cascade,
  theme      text not null,     -- the notebook (user_themes.id)
  term       text not null,     -- canonical form, in the sheets' language
  sense      text,              -- short label when the notebook has another entry with the same term
  forms      jsonb not null default '[]'::jsonb,  -- ["…", "…"]: the exact strings that can be underlined
  kind       text,              -- kept as data, never shown
  definition text not null,     -- one or two sentences
  confidence text not null check (confidence in ('sure', 'unsure')),
  doubt      text,              -- one sentence for the reader, when unsure
  spelling   text,              -- a faulty spelling found in a sheet
  photo      jsonb,             -- {"slug": "<sheet slug>", "file": "<file under img/>"}, one photo at most
  related    jsonb not null default '[]'::jsonb,  -- ["term", "term (sense)"]
  sheets     jsonb not null default '[]'::jsonb,  -- [{slug, quote, where}]; where: text | title | caption | chip
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- One entry per word and sense in a notebook, the term and the sense whatever their case: the identity `rb.py` gives
-- an entry (_glossary_key: both trimmed, case ignored), so two `glossary put` at once cannot insert « le kite » and
-- « Le Kite » as two rows for one word (the second is refused, 23505, and `rb.py` merges into the first). The key:
-- public.p10_gl_key, Python's whatever the database's collation (see just before the table).
-- The earlier versions of this index compared the sense as written (glossary_words_one_entry), then term and sense
-- with lower() under the database's collation (glossary_words_one_entry_ci): each is dropped once the new one exists,
-- so a backend that had one is never without the rule, and a re-run rebuilds nothing. Two rows the new key finds
-- equal (written before it, under "C"): the new index is not made and the previous one stays, with a warning (merge
-- the two entries, then re-run this file).
do $$
begin
  if to_regclass('public.glossary_words_one_entry_key') is null then
    begin
      create unique index glossary_words_one_entry_key
        on public.glossary_words (user_id, theme, public.p10_gl_key(term), public.p10_gl_key(sense));
    exception when unique_violation then
      raise warning 'reelbook: two glossary entries of a notebook are one word once trimmed and in lower case (Unicode): glossary_words_one_entry_key not made, the previous index kept; merge them, then re-run this file';
    end;
  end if;
  if to_regclass('public.glossary_words_one_entry_key') is not null then
    drop index if exists public.glossary_words_one_entry_ci;
  else
    create unique index if not exists glossary_words_one_entry_ci
      on public.glossary_words (user_id, theme, lower(term), lower(coalesce(sense, '')));
  end if;
end $$;
drop index if exists public.glossary_words_one_entry;

drop trigger if exists glossary_words_touch on public.glossary_words;
create trigger glossary_words_touch before update on public.glossary_words
  for each row execute function public.touch_updated_at();

alter table public.glossary_words enable row level security;
drop policy if exists "own glossary words" on public.glossary_words;
create policy "own glossary words" on public.glossary_words
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

-- The account on its own rows (RLS above decides which): `rb.py glossary put` inserts and updates, the app only selects.
-- Nothing for anon.
grant select, insert, update, delete on public.glossary_words to authenticated;

-- Which sheets the glossary pass has read (P11 G2a, decision 9): one row per sheet of a notebook of an account, with
-- the sheet's updated_at when the pass read it. A sheet needs the pass when it has no row here, or when its updated_at
-- is later than sheet_updated_at (it was republished). A sheet where the pass found no word gets its row too, so it is
-- not read again every night. Contract: docs/audit-design/P11-glossary.md › Data contract › Which sheets had the pass.
--   - Written by tools/rb.py signed in as the account (`rb.py glossary put`, after the entries are written): one
--     upsert on the primary key, so two commands at once (the computer and the hosted worker) leave one row per sheet.
--   - Read by tools/rb.py only (`glossary sheets --pending`, `glossary pending`); the app does not use this table.
--   - theme is user_themes.id, slug is sheets.slug: no foreign key on purpose, as glossary_words. A row whose sheet no
--     longer exists is ignored; nothing in sheets or in `rb.py publish` changes. Deleting the account deletes its rows.
-- Re-run this whole file to create it (idempotent, additive: nothing else changes).
-- Current accounts: nothing changes, the table is new and empty until a pass records a sheet; until then every sheet
-- of a technique notebook counts as not read yet.
-- A backend without it keeps working: `glossary put` writes the entries and says that passes are not recorded,
-- `glossary sheets --pending` and `glossary pending` take every sheet as not read yet.
create table if not exists public.glossary_passes (
  user_id          uuid not null default auth.uid() references auth.users (id) on delete cascade,
  theme            text not null,          -- the notebook (user_themes.id)
  slug             text not null,          -- the sheet (sheets.slug)
  sheet_updated_at timestamptz not null,   -- sheets.updated_at when the pass read the sheet
  passed_at        timestamptz not null default now(),
  primary key (user_id, theme, slug)
);

alter table public.glossary_passes enable row level security;
drop policy if exists "own glossary passes" on public.glossary_passes;
create policy "own glossary passes" on public.glossary_passes
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

-- The account on its own rows (RLS above decides which): `rb.py glossary put` upserts, the readers select.
-- Nothing for anon.
grant select, insert, update, delete on public.glossary_passes to authenticated;

-- service_role, for the Edge Function share (P11 G5, supabase/functions/share/words.ts): a session sent to a partner
-- carries the glossary words of its sheets. Once the copy is done, the function reads the sender's entries of the
-- copied sheets, inserts the entries the recipient does not have, and adds forms and sheets to those the recipient
-- has (update). It never deletes. It has no right on glossary_passes and needs none: a copied sheet stays to read,
-- the recipient's own pass reads it. RLS does not apply to service_role. Here and not in the share section: this
-- table is created after it.
-- Re-run this whole file (idempotent, additive). Current accounts and shares already made: nothing changes; the
-- function without this right, or without this table, shares the session, sheets and photos as before.
grant select, insert, update on public.glossary_words to service_role;

-- ---------------------------------------------------------------------------
-- P10 slice 2 — the server's access (lot S1; decisions 17, 22, 24, 25 and 26 of docs/audit-design/P10-hosted.md).
-- The hosted worker makes the sheets of every served account without any user's session: it signs in as the Postgres
-- role reelbook_worker (a JWT { role: "reelbook_worker", kid } signed by the project's owner; only that token is on the
-- server) and reaches the data through the worker_* functions below and nothing else:
--   worker_claim          takes the next queued link of a served account (one account after the other, and at most one
--                         live lease per account), with a lease and an attempt id chosen by the worker; refuses past
--                         the account's monthly videos, its spend of the day, the whole server's spend of the month
--                         (worker_settings.month_cap_usd) and while worker_settings.paused is true;
--   worker_heartbeat      keeps a live lease alive (an ended lease never comes back);
--   worker_publish_begin  declares the sheet slugs whose photos the worker will upload, after the account's photo and
--                         sheet room and the beta lock on photos: only then may it write there (worker_slugs);
--   worker_publish        writes the sheets (and the session) in one piece, never over a slug the account already has
--                         except the page a « Redo » is about, and that page only as the claim handed it (stale_page
--                         when it changed since), closes the request and writes its cost;
--   worker_settle         ends any other attempt (an error, a retry later, a video too long, a lease given back);
--   worker_add_theme      adds a notebook to the account of a live lease, as `rb.py add-theme` does;
--   worker_holds          the storage read check (<uid>/<slug>/img/<file>: the Redo page's folders from the claim on,
--                         then the declared ones);
--   worker_may_write      the storage insert and update check (the folders declared by an accepted worker_publish_begin
--                         of this attempt, and only names of this attempt: « <the attempt's uuid>-<file> », so no file
--                         the computer, the app or another attempt wrote is ever replaced).
-- Every worker_* function checks the token's kid against worker_keys (revoking a key = setting its revoked_at), and the
-- ones that take a request check that the attempt is that request's (bad_attempt otherwise, nothing written).
-- Replayed with the same attempt id, worker_claim, worker_publish and worker_settle answer what they did the first time.
-- Lease, attempt and counters live in request_claims, worker_slugs and processing_ledger, which no client reads or
-- writes; requests (which the user may update) only gets its status, processed_at, slug, reason and note, as `rb.py`
-- writes them. Lock order everywhere: the requests row, then its request_claims row, then the account's lock (the one of
-- its quota), then the page's rows; worker_claim only tries the account's lock (a busy account waits for the next claim).
-- A lease that ends without a word (a worker killed) gives the link back to the queue at the next claim, only when the
-- request still shows that claim (status processing, processed_at = the claim's claimed_at): a link the computer, the
-- user or `rb.py requeue-stuck` changed meanwhile is theirs. A link whose round of claims is spent (worker_settings.
-- max_attempts) shows an error (reason other); the user's « Try again » opens a new round, twice at most (goal 6).
-- Who is served (served(), decision 25): with a row in beta_settings, every confirmed account that is not exempt (the
-- seat holders, as beta_accounts() counts them, and the accounts admitted through a share's invitation). Whatever
-- beta_settings says, account_quotas.served decides for one account: true serves it (the owner's account, exempt, holds
-- no seat), false never does; null follows the rule. Without the beta_settings row nobody else is served.
-- What counts (decisions 17 and 26): a video the server published, in the calendar month (UTC); the first « Redo » of a
-- page that exists, published over that same page, is free; each following one counts. account_quotas.
-- max_videos_per_month (10 by default) is the limit.
-- my_processing() tells the app; send_feedback() keeps the « Send feedback » form (feedback table).
-- Added after the glossary: re-run this whole file to create it (idempotent, additive: nothing else changes).
-- Current accounts: nothing changes for the app, the computer or `rb.py` (no column nor trigger is added to requests;
-- its reason check only gains 'too_long', above). The tables start empty and no key exists: nothing is processed by
-- the server until the owner adds a worker_keys row and the server holds the matching token.
-- An own backend runs this section too: the role is created when the project allows it (a warning otherwise, and the
-- worker's grants and storage policies are skipped); nothing calls these functions there.
-- ---------------------------------------------------------------------------

-- The monthly limit of one account (null in an older row: the default) and the serve override.
alter table public.account_quotas add column if not exists max_videos_per_month int default 10 check (max_videos_per_month >= 0);
alter table public.account_quotas add column if not exists served boolean;   -- null: the rule; true: served; false: never

-- The server's settings: one row, made here once with the values of decision 25 and the coordinator's choices, then
-- changed by the owner (update public.worker_settings set month_cap_usd = …). Without the row the server makes nothing.
-- To stop the server: update public.worker_settings set paused = true. Never delete the row: a later replay of this
-- file makes it again, paused: without the row the server was stopped, and a replay never starts it (Codex 3743 on
-- #168). A replay inserts the row only when there is none and never touches an existing one (paused, the caps): a new
-- base is born paused too, and the owner starts the server with « update public.worker_settings set paused = false; »
-- once the links already queued are checked (server/deploy/RUNBOOK-fr.md, section 11, step 7; Codex pass 3 of #168).
-- video_cap_usd (S1c): what one video may cost (decision 12, the worker's per-video cap); the server takes a link only
-- while the month has that much left under month_cap_usd, as the worker itself checks (so the 780 $ hold).
create table if not exists public.worker_settings (
  id                  boolean primary key default true check (id),
  month_cap_usd       numeric(10, 2) not null default 780 check (month_cap_usd >= 0),   -- the whole server, per calendar month (UTC)
  account_day_cap_usd numeric(10, 2) not null default 3 check (account_day_cap_usd >= 0), -- one account, per day (UTC)
  max_attempts        int not null default 4 check (max_attempts between 1 and 10),     -- claims of one link per round
  paused              boolean not null default false,                                    -- true: the server takes no link
  video_cap_usd       numeric(10, 2) not null default 1.50 check (video_cap_usd >= 0),  -- room kept for one more video (S1c)
  updated_at          timestamptz not null default now()
);
alter table public.worker_settings add column if not exists paused boolean not null default false;
alter table public.worker_settings add column if not exists video_cap_usd numeric(10, 2) not null default 1.50 check (video_cap_usd >= 0);
alter table public.worker_settings enable row level security;
revoke all on public.worker_settings from anon, authenticated, service_role;
insert into public.worker_settings (id, paused) values (true, true) on conflict (id) do nothing;

-- The keys the server may sign in with: the kid of each token the owner signed. Never the token nor the secret.
create table if not exists public.worker_keys (
  kid        text primary key check (kid ~ '^[A-Za-z0-9_-]{8,64}$'),
  note       text,
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);
alter table public.worker_keys enable row level security;
revoke all on public.worker_keys from anon, authenticated, service_role;

-- One row per request the server ever claimed: the attempt in progress (attempt, claimed_at, lease_until; lease_until is
-- null once it ended), the claims of this round (attempts), when it may be claimed again (not_before), the folders the
-- attempt may read (slugs: the « Redo » page's from the claim, then the declared ones), whether the server showed an
-- error on the link (errored) and how many « Try again » opened a new round (manual_retries, 2 at most). request_id has
-- no foreign key on purpose: the attempt keeps its account (user_id) when the link is removed while it is made.
create table if not exists public.request_claims (
  request_id     uuid primary key,
  user_id        uuid not null references auth.users (id) on delete cascade,
  attempt        uuid not null unique,
  claimed_at     timestamptz not null,
  lease_until    timestamptz,
  attempts       int not null default 1 check (attempts >= 0),
  not_before     timestamptz,
  slugs          text[] not null default '{}',
  errored        boolean not null default false,
  manual_retries int not null default 0 check (manual_retries between 0 and 2),
  page_hash      text                -- a « Redo »: the page as the claim handed it (p10_page_hash), null otherwise
);
alter table public.request_claims add column if not exists errored boolean not null default false;
alter table public.request_claims add column if not exists page_hash text;
alter table public.request_claims add column if not exists manual_retries int not null default 0 check (manual_retries between 0 and 2);
create index if not exists request_claims_user_idx on public.request_claims (user_id, claimed_at);
create index if not exists request_claims_lease_idx on public.request_claims (lease_until) where lease_until is not null;
alter table public.request_claims enable row level security;
revoke all on public.request_claims from anon, authenticated, service_role;

-- The photo folders a worker_publish_begin accepted, with the request and the attempt that declared them last: the
-- same link made again (a restart, the next attempt) finds its own files, and a folder no sheet uses is traced to its
-- link (an orphan: a row here whose slug is no sheet of the account). Never read by a client.
create table if not exists public.worker_slugs (
  user_id     uuid not null references auth.users (id) on delete cascade,
  slug        text not null,
  request_id  uuid not null,
  attempt     uuid not null,
  declared_at timestamptz not null default now(),
  primary key (user_id, slug)
);
alter table public.worker_slugs enable row level security;
revoke all on public.worker_slugs from anon, authenticated, service_role;

-- One row per attempt that ended (decision 21: the cost follow-up), whatever its outcome, with the answer the worker
-- got (answer, given again to a replay). request_id has no foreign key on purpose: the cost stays when the link is
-- removed. user_id is cleared when the account is deleted. cost_reported: the worker's cost is in (once).
create table if not exists public.processing_ledger (
  attempt       uuid primary key,
  user_id       uuid references auth.users (id) on delete set null,
  request_id    uuid,
  at            timestamptz not null default now(),
  outcome       text not null check (outcome in ('published', 'failed', 'retry', 'too_long', 'released', 'expired', 'lost')),
  reason        text,
  counted       boolean not null default false,        -- one of the account's videos of the month
  usd           numeric(10, 4) not null default 0 check (usd >= 0),
  calls         int check (calls >= 0),
  seconds       numeric(10, 1) check (seconds >= 0),   -- the attempt's own time
  duration_s    numeric(10, 1) check (duration_s >= 0),-- the video's length
  platform      text,
  kind          text not null default 'video' check (kind in ('video', 'glossary')),
  redo          text,                                   -- a « Redo » published over its page: that page (requests.slug)
  prompt        text,                                   -- the prompt's version
  cost_reported boolean not null default false,
  answer        jsonb
);
alter table public.processing_ledger add column if not exists cost_reported boolean not null default false;
alter table public.processing_ledger add column if not exists answer jsonb;
-- P10 S1b (Codex passes 1 and 2 on #161): a published attempt's sheets, each with its identity and the version it
-- published ({slug: {"id", "updated_at"}}), and their notebooks (worker_glossary_put writes on them only), and on a
-- glossary row the video attempt it was for (a glossary row is never an attempt: p10_pair, p10_to_computer).
alter table public.processing_ledger add column if not exists wrote_sheets jsonb;
alter table public.processing_ledger add column if not exists wrote_themes text[];
alter table public.processing_ledger add column if not exists glossary_of uuid;
create index if not exists processing_ledger_at_idx on public.processing_ledger (at);
create index if not exists processing_ledger_user_idx on public.processing_ledger (user_id, at);
create index if not exists processing_ledger_request_idx on public.processing_ledger (request_id, at);   -- p10_to_computer (S1c)
alter table public.processing_ledger enable row level security;
revoke all on public.processing_ledger from anon, authenticated, service_role;

-- « Send feedback » (decision 20): text, an optional screenshot (a data URL, at most about 1 MB) and what the app adds
-- (page, version). Written only through send_feedback(); read by the owner. Deleted with the account.
create table if not exists public.feedback (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references auth.users (id) on delete cascade,
  body       text not null check (char_length(body) between 1 and 4000),
  shot       text check (char_length(shot) <= 1400000 and shot ~ '^data:image/(jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$'),
  context    jsonb not null default '{}'::jsonb check (jsonb_typeof(context) = 'object' and octet_length(context::text) <= 4000),
  created_at timestamptz not null default now()
);
create index if not exists feedback_user_idx on public.feedback (user_id, created_at);
alter table public.feedback enable row level security;
revoke all on public.feedback from anon, authenticated, service_role;

-- The token's key: its role and a kid of worker_keys not revoked, or 42501 (PostgREST answers 403).
create or replace function public.p10_worker_kid() returns text
language plpgsql stable security definer set search_path = '' as $$
declare c jsonb := auth.jwt();
begin
  if c->>'role' is distinct from 'reelbook_worker' or not exists
     (select 1 from public.worker_keys w where w.kid = c->>'kid' and w.revoked_at is null) then
    raise exception using errcode = '42501', message = 'worker: unknown or revoked key';
  end if;
  return c->>'kid';
end $$;

-- Who the server makes videos for (decision 25), see the head of this section.
create or replace function public.served(uid uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce(q.served,
    exists (select 1 from public.beta_settings b where b.id)
    and exists (select 1 from auth.users u where u.id = uid
                and (u.email_confirmed_at is not null or u.phone_confirmed_at is not null)
                and (u.banned_until is null or u.banned_until <= now()))
    and lower(coalesce(q.note, '')) not like 'exempt%')
  from (select 1) as one left join public.account_quotas q on q.user_id = uid
$$;

-- The account's videos counted this month (UTC), and its limit.
create or replace function public.p10_used(uid uuid) returns int
language sql stable security definer set search_path = '' as $$
  select count(*)::int from public.processing_ledger l
  where l.user_id = uid and l.counted and l.at >= date_trunc('month', now() at time zone 'utc') at time zone 'utc'
$$;

create or replace function public.p10_limit(uid uuid) returns int
language sql stable security definer set search_path = '' as $$
  select coalesce(q.max_videos_per_month, 10) from (select 1) as one left join public.account_quotas q on q.user_id = uid
$$;

-- A slug the worker may use: a new one is [a-z0-9] words joined by « - » (80 characters at most) and never a route the
-- app reads before a sheet's slug (app/index.html, route(): #settings, #welcome, #search, #demo, and a share's
-- #s-<22 characters>); a slug of the page a « Redo » is about (p_own) may be any older one `rb.py` published
-- (`old_squat`, `Ex.Two`, `équilibre`) that is a safe path component: not empty, 200 characters at most, no « / » nor
-- « \ », no control character, no « .. », not « . ».
create or replace function public.p10_slug_ok(x text, p_own text[]) returns boolean
language sql immutable security definer set search_path = '' as $$
  select x is not null and (
    (length(x) <= 80 and x ~ '^[a-z0-9]+(-[a-z0-9]+)*$'
     and x not in ('settings', 'welcome', 'search', 'demo') and x !~ '^s-[A-Za-z0-9_-]{22}$')
    or (x = any (coalesce(p_own, '{}')) and length(x) between 1 and 200 and strpos(x, '/') = 0 and strpos(x, '\') = 0
        and x !~ '[[:cntrl:]]' and strpos(x, '..') = 0 and x <> '.'))
$$;

-- The library of built-in notebooks of app/config.js (id, title, groups), as `rb.py add-theme` reads it: worker_add_theme
-- adds one, p10_taken keeps their ids from new slugs (a sheet « strength » would open instead of the notebook: the
-- router reads a sheet first). tests/p10-worker-schema.test.cjs checks this copy against the file.
create or replace function public.p10_library() returns jsonb
language sql immutable security definer set search_path = '' as $$
  select '[
    {"id": "strength", "title": "Strength", "groups": ["Shoulders", "Arms", "Abs", "Back", "Core", "Hips", "Knees", "Legs", "Mobility"]},
    {"id": "yoga", "title": "Yoga & stretching", "groups": ["Back", "Hips", "Shoulders", "Legs", "Breathing", "Flows"]},
    {"id": "fight", "title": "Fight techniques", "groups": ["Punches", "Kicks & knees", "Defense", "Clinch & grappling", "Footwork", "Bag & pads"]},
    {"id": "kitesurf", "title": "Kitesurf", "groups": ["Kite control", "Water start", "Riding", "Transitions", "Jumps & tricks", "Safety"]},
    {"id": "kitefoil", "title": "Kitefoil", "groups": ["Start", "Balance", "Carving", "Transitions", "Light wind", "Safety"]},
    {"id": "wingfoil", "title": "Wingfoil", "groups": ["Wing handling", "Take-off", "Pumping", "Jibes & tacks", "Waves", "Safety"]},
    {"id": "wakeboard", "title": "Wakeboard", "groups": ["Start", "Edging", "Jumps", "Grabs & spins", "Obstacles", "Falls"]},
    {"id": "surf", "title": "Surfing", "groups": ["Paddling", "Take-off", "Turns", "Reading waves", "Fitness", "Safety"]},
    {"id": "swim", "title": "Swimming", "groups": ["Freestyle", "Breaststroke", "Backstroke", "Butterfly", "Breathing", "Open water"]},
    {"id": "run", "title": "Running", "groups": ["Form", "Drills", "Strength", "Sessions", "Recovery"]},
    {"id": "bike", "title": "Cycling", "groups": ["Position", "Pedalling", "Climbing", "Descending", "Maintenance", "Sessions"]},
    {"id": "hike", "title": "Hiking & trail", "groups": ["Uphill", "Downhill", "Poles", "Packing", "Nutrition"]},
    {"id": "climb", "title": "Climbing & bouldering", "groups": ["Footwork", "Grips", "Body position", "Dynamic moves", "Finger care"]},
    {"id": "snow", "title": "Ski & snowboard", "groups": ["Carving", "Moguls", "Powder", "Park", "Off-piste"]},
    {"id": "ride", "title": "Horse riding", "groups": ["Seat", "Aids", "Transitions", "Jumping", "Groundwork"]},
    {"id": "racket", "title": "Tennis & padel", "groups": ["Serve", "Forehand", "Backhand", "Volley", "Footwork"]},
    {"id": "golf", "title": "Golf", "groups": ["Grip & set-up", "Swing", "Chipping", "Putting", "Course"]},
    {"id": "pilates", "title": "Pilates", "groups": ["Core", "Spine", "Hips", "Shoulders", "Reformer", "Flows"]},
    {"id": "barre", "title": "Barre", "groups": ["Legs", "Glutes", "Arms", "Core", "Posture", "Flows"]},
    {"id": "pole", "title": "Pole dance", "groups": ["Spins", "Climbs", "Inverts", "Holds", "Floorwork", "Conditioning"]},
    {"id": "dance", "title": "Dance", "groups": ["Basics", "Combos", "Isolations", "Turns", "Musicality"]},
    {"id": "mobility", "title": "Mobility & rehab", "groups": ["Neck", "Shoulders", "Spine", "Hips", "Knees", "Ankles & feet"]},
    {"id": "prenatal", "title": "Prenatal & postnatal", "groups": ["Pregnancy", "Birth prep", "Postnatal", "Core & floor", "Breathing"]},
    {"id": "floor", "title": "Pelvic floor & core", "groups": ["Breathing", "Deep core", "Pelvic floor", "Posture", "Routines"]},
    {"id": "breath", "title": "Breathwork & meditation", "groups": ["Breathing", "Calm", "Focus", "Sleep", "Routines"]},
    {"id": "cook", "title": "Cooking", "groups": ["Basics & knife skills", "Breakfast", "Mains", "Sides & salads", "Desserts", "Batch cooking"]},
    {"id": "nutrition", "title": "Nutrition & meal prep", "groups": ["Protein", "Hydration", "Planning", "Snacks", "Supplements"]},
    {"id": "beauty", "title": "Beauty & skincare", "groups": ["Skin", "Hair", "Nails", "Face massage", "Routines"]},
    {"id": "crafts", "title": "Sewing & crafts", "groups": ["Sewing", "Knitting & crochet", "Patterns", "Repairs", "DIY"]}
  ]'::jsonb
$$;

-- A folder name Supabase Storage takes as part of an object key (Codex 1865). The API refuses a key outside
-- VALID_OBJECT_KEY of supabase/storage, src/storage/limits.ts (master, commit e00277a, 2026-10-12):
--   const VALID_OBJECT_KEY = /^[A-Za-z0-9_/!.*'() &$=@;:+,?-]*$/
-- the same characters here, without « / » (one path component), and never empty. An older slug a Redo keeps
-- (« équilibre ») may be outside it: its sheet can be rewritten, but no photo can be written into its folder.
create or replace function public.p10_storage_ok(x text) returns boolean
language sql immutable security definer set search_path = '' as $$
  select x is not null and x ~ '^[A-Za-z0-9_!.*''() &$=@;:+,?-]+$'
$$;

-- The video a sheet or a session comes from, as `rb.py` compares two of them (_same_url): source->>'url' trimmed, and
-- without its trailing « / ». Null when there is none.
create or replace function public.p10_video(p_source jsonb) returns text
language sql immutable security definer set search_path = '' as $$
  select nullif(rtrim(regexp_replace(case when jsonb_typeof(p_source) = 'object' then coalesce(p_source->>'url', '') else '' end,
                                     '^\s+|\s+$', '', 'g'), '/'), '')
$$;

-- A sheet's or a session's source as the worker sends it, with the share marks the backend keeps (Codex 2422): every
-- key starting with « share » (share, share_state, share_kind, shared_by) is dropped from the worker's, and the ones
-- the row holds now (p_old, a « Redo ») are kept.
create or replace function public.p10_source(p_new jsonb, p_old jsonb) returns jsonb
language sql immutable security definer set search_path = '' as $$
  select coalesce((select jsonb_object_agg(e.key, e.value) from jsonb_each(case when jsonb_typeof(p_new) = 'object' then p_new else '{}' end) e
                   where e.key not like 'share%'), '{}'::jsonb)
      || coalesce((select jsonb_object_agg(e.key, e.value) from jsonb_each(case when jsonb_typeof(p_old) = 'object' then p_old else '{}' end) e
                   where e.key like 'share%'), '{}'::jsonb)
$$;

-- The photos a sheet's html shows: every « img/<name> » (the name runs up to a quote, a space, « ? », « # », « ) »,
-- « < », « > », « & » or a backslash), once each.
create or replace function public.p10_imgs(p_html text) returns text[]
language sql immutable security definer set search_path = '' as $$
  select coalesce(array_agg(distinct m[1]), '{}') from regexp_matches(coalesce(p_html, ''),
    '(?:^|[^A-Za-z0-9_.-])img/([^"''[:space:]?#)<>&\\]*)', 'g') m
$$;

-- The page a « Redo » writes over, as it is now (its sheets and its session rows): the claim keeps it
-- (request_claims.page_hash), worker_publish compares it under the rows' locks (a newer version is never replaced).
create or replace function public.p10_page_hash(uid uuid, p_sheets text[], p_session text) returns text
language sql stable security definer set search_path = '' as $$
  select md5(coalesce((select jsonb_agg(to_jsonb(s) order by s.slug)::text from public.sheets s
                       where s.user_id = uid and s.slug = any (coalesce(p_sheets, '{}'))), '[]')
             || '|' || coalesce((select to_jsonb(s)::text from public.sessions s where s.user_id = uid and s.slug = p_session), ''))
$$;

-- The request and the attempt go together (Codex 2122): the attempt is the request's claim now, or one that ended on it.
-- Checked before anything is written; a wrong pair answers bad_attempt.
create or replace function public.p10_pair(p_request uuid, p_attempt uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.request_claims k where k.attempt = p_attempt and k.request_id = p_request)
      or exists (select 1 from public.processing_ledger l where l.attempt = p_attempt and l.request_id = p_request
                 and l.glossary_of is null)   -- a glossary row (S1b) is not an attempt of the request (Codex 3235 on #161)
$$;

-- The page a « Redo » is about (the request's note starts with « Redo: », its slug names the page: a sheet's slug, or
-- session/<slug>), when that page exists: the slugs it may write over. Nothing for any other request, nor for a page
-- removed since (that link is made as a new video, and counts).
create or replace function public.p10_redo_own(uid uuid, p_note text, p_slug text,
  out redo text, out sheets text[], out session text)
language plpgsql stable security definer set search_path = '' as $$
declare v text;
begin
  sheets := '{}';
  if coalesce(p_note, '') !~ '^Redo:' or coalesce(p_slug, '') = '' then return; end if;
  if p_slug like 'session/%' then
    v := substr(p_slug, 9);
    if not public.p10_slug_ok(v, array[v])
       or not exists (select 1 from public.sessions s where s.user_id = uid and s.slug = v) then
      return;
    end if;
    redo := p_slug; session := v;
    -- of the session's items, only the sheets made from the session's own video (Codex 1903): an exercise added from
    -- another video (« Add to session ») is shown to the worker read-only (p10_redo_others), never written over
    select coalesce(array_agg(distinct i->>'slug') filter (where jsonb_typeof(i->'slug') = 'string'
                    and public.p10_slug_ok(i->>'slug', array[i->>'slug'])), '{}') into sheets
      from public.sessions s, jsonb_array_elements(case when jsonb_typeof(s.items) = 'array' then s.items else '[]' end) i
      where s.user_id = uid and s.slug = v and public.p10_video(s.source) is not null
        and exists (select 1 from public.sheets h where h.user_id = uid and h.slug = i->>'slug'
                    and public.p10_video(h.source) = public.p10_video(s.source));
  else
    if not public.p10_slug_ok(p_slug, array[p_slug])
       or not exists (select 1 from public.sheets s where s.user_id = uid and s.slug = p_slug) then
      return;
    end if;
    redo := p_slug; sheets := array[p_slug];
  end if;
end $$;

-- The other sheets of the session a « Redo » is about (Codex 1903): the sheets of its items that exist and come from
-- another video (or from none). The worker gets them read-only (page.read_only), may keep them in the session's items,
-- and never publishes them (bad_doc). Empty for any other request.
create or replace function public.p10_redo_others(uid uuid, p_note text, p_slug text) returns text[]
language sql stable security definer set search_path = '' as $$
  select coalesce(array_agg(distinct h.slug), '{}')
  from public.p10_redo_own(uid, p_note, p_slug) o
  join public.sessions s on s.user_id = uid and s.slug = o.session
  cross join lateral jsonb_array_elements(case when jsonb_typeof(s.items) = 'array' then s.items else '[]' end) i
  join public.sheets h on h.user_id = uid and h.slug = i->>'slug'
  where o.session is not null and jsonb_typeof(i->'slug') = 'string' and not (h.slug = any (o.sheets))
$$;

-- A note the worker writes on a request: a « Redo: » first line of the old note is kept first, as `rb.py error` does.
create or replace function public.p10_note(p_old text, p_text text) returns text
language sql immutable security definer set search_path = '' as $$
  select case when coalesce(p_old, '') ~ '^Redo:' then split_part(p_old, E'\n', 1) || E'\n' || left(p_text, 2000)
              else left(p_text, 2000) end
$$;

-- The answer kept for an attempt that ended (the replay of worker_publish or worker_settle): the one the worker got.
create or replace function public.p10_answer(a uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(l.answer,
    jsonb_build_object('ok', l.outcome not in ('expired', 'lost'), 'outcome', l.outcome, 'counted', l.counted)
    || case when l.outcome in ('expired', 'lost') then '{"error": "lease_lost"}'::jsonb else '{}' end) || '{"replay": true}'::jsonb
  from public.processing_ledger l where l.attempt = a
$$;

-- One attempt's row of the ledger, its cost read from p_cost ({usd, calls, seconds, duration_s, platform, kind,
-- prompt}; a missing or bad number is left empty, usd is kept between 0 and 100; a valid usd alone is a cost). A row
-- already written without a cost (the lease's end, or an answer kept before a late call: Codex 2279) gets the cost the
-- worker reports late, once; a cost already known is never replaced.
create or replace function public.p10_ledger(p_attempt uuid, uid uuid, rid uuid, p_outcome text, p_reason text,
  p_counted boolean, p_cost jsonb, p_redo text) returns void
language plpgsql volatile security definer set search_path = '' as $$
declare j jsonb := case when jsonb_typeof(p_cost) = 'object' then p_cost else '{}'::jsonb end;
  num text := '^[0-9]+(\.[0-9]+)?$';
  v_has boolean := coalesce(j->>'usd' ~ num, false);
  v_usd numeric := least(case when j->>'usd' ~ num then (j->>'usd')::numeric else 0 end, 100);
  v_calls int := case when j->>'calls' ~ '^[0-9]{1,6}$' then (j->>'calls')::int end;
  v_secs numeric := case when j->>'seconds' ~ num then least((j->>'seconds')::numeric, 1e8) end;
  v_dur numeric := case when j->>'duration_s' ~ num then least((j->>'duration_s')::numeric, 1e8) end;
  v_plat text := left(j->>'platform', 32);
  v_knd text := case when j->>'kind' = 'glossary' then 'glossary' else 'video' end;
  v_prm text := left(j->>'prompt', 64);
begin
  insert into public.processing_ledger (attempt, user_id, request_id, outcome, reason, counted, usd, calls, seconds,
                                        duration_s, platform, kind, redo, prompt, cost_reported)
  values (p_attempt, uid, rid, p_outcome, p_reason, p_counted, v_usd, v_calls, v_secs, v_dur, v_plat, v_knd, p_redo, v_prm, v_has)
  on conflict (attempt) do update set usd = excluded.usd, calls = excluded.calls, seconds = excluded.seconds,
    duration_s = excluded.duration_s, platform = excluded.platform, kind = excluded.kind, prompt = excluded.prompt,
    cost_reported = true
    where not public.processing_ledger.cost_reported and excluded.cost_reported;
end $$;

-- A lease that ended (called with its request_claims row locked): the link goes back to the queue when the request still
-- shows that claim, or shows an error (reason other) when its round of claims is spent; the attempt is « expired ».
create or replace function public.p10_expire(c public.request_claims, p_cost jsonb) returns void
language plpgsql volatile security definer set search_path = '' as $$
declare v_max int := coalesce((select w.max_attempts from public.worker_settings w where w.id), 4);
begin
  if c.attempts >= v_max then
    update public.requests r set status = 'error', reason = 'other', processed_at = now(),
        note = public.p10_note(r.note, 'Reelbook tried several times and could not make this video.')
      where r.id = c.request_id and r.status = 'processing' and r.processed_at = c.claimed_at;
    if found then update public.request_claims k set errored = true where k.request_id = c.request_id; end if;
  else
    update public.requests r set status = 'queued', processed_at = null
      where r.id = c.request_id and r.status = 'processing' and r.processed_at = c.claimed_at;
  end if;
  update public.request_claims k set lease_until = null where k.request_id = c.request_id;
  perform public.p10_ledger(c.attempt, c.user_id, c.request_id, 'expired', null, false, p_cost, null);
  update public.processing_ledger l set answer = '{"ok": false, "error": "lease_lost"}' where l.attempt = c.attempt and l.answer is null;
end $$;

-- Leases that ended without a word. The link's row is locked first (a row someone else holds now is left for the next
-- claim), then its claim's.
create or replace function public.p10_sweep() returns int
language plpgsql volatile security definer set search_path = '' as $$
declare c public.request_claims; v_id uuid; v_got uuid; n int := 0;
begin
  for v_id in select k.request_id from public.request_claims k where k.lease_until < now() loop
    select r.id into v_got from public.requests r where r.id = v_id for update skip locked;
    if v_got is null and exists (select 1 from public.requests r where r.id = v_id) then continue; end if;
    select * into c from public.request_claims k where k.request_id = v_id and k.lease_until < now() for update skip locked;
    if not found then continue; end if;
    perform public.p10_expire(c, null);
    n := n + 1;
  end loop;
  return n;
end $$;

-- What the worker needs about one claimed request: the request, the lease, the account's notebooks and slugs, its
-- monthly count, and for a « Redo » the page as it is published (sheets and session rows, without user_id), with
-- read_only: the session's sheets from another video, which it keeps but never publishes (Codex 1903).
create or replace function public.p10_claim_payload(rid uuid, replay boolean) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare c public.request_claims; r public.requests; o record; page jsonb;
begin
  select * into c from public.request_claims k where k.request_id = rid;
  select * into r from public.requests q where q.id = rid;
  select * into o from public.p10_redo_own(r.user_id, r.note, r.slug);
  if o.redo is not null then
    page := jsonb_build_object(
      'session', (select to_jsonb(s) - 'user_id' from public.sessions s where s.user_id = r.user_id and s.slug = o.session),
      'sheets', (select coalesce(jsonb_agg(to_jsonb(s) - 'user_id' order by s.slug), '[]') from public.sheets s
                 where s.user_id = r.user_id and s.slug = any (o.sheets)),
      'read_only', (select coalesce(jsonb_agg(to_jsonb(s) - 'user_id' order by s.slug), '[]') from public.sheets s
                    where s.user_id = r.user_id and s.slug = any (public.p10_redo_others(r.user_id, r.note, r.slug))));
  end if;
  return jsonb_build_object('ok', true, 'replay', replay,
    'request', jsonb_build_object('id', r.id, 'user_id', r.user_id, 'url', r.url, 'theme', r.theme, 'note', r.note,
                                  'slug', r.slug, 'reason', r.reason, 'created_at', r.created_at),
    'attempt', c.attempt, 'claimed_at', c.claimed_at, 'lease_until', c.lease_until, 'attempts', c.attempts,
    'redo', o.redo, 'page', page, 'page_version', c.page_hash,
    'account', jsonb_build_object(
      'themes', (select coalesce(jsonb_agg(to_jsonb(t) - 'user_id' order by t.position, t.id), '[]') from public.user_themes t where t.user_id = r.user_id),
      'sheets', (select coalesce(jsonb_agg(jsonb_build_object('slug', s.slug, 'kind', s.kind) order by s.slug), '[]') from public.sheets s where s.user_id = r.user_id),
      'sessions', (select coalesce(jsonb_agg(jsonb_build_object('slug', s.slug, 'items', s.items) order by s.slug), '[]') from public.sessions s where s.user_id = r.user_id),
      'used', public.p10_used(r.user_id), 'limit', public.p10_limit(r.user_id)));
end $$;

-- The server's spend of the calendar month (UTC): the whole ledger, glossary passes included (decision 28).
create or replace function public.p10_month_spent() returns numeric
language sql stable security definer set search_path = '' as $$
  select coalesce(sum(l.usd), 0) from public.processing_ledger l
    where l.at >= date_trunc('month', now() at time zone 'utc') at time zone 'utc'
$$;

-- Has this account spent its cap of the day (UTC)?
create or replace function public.p10_day_capped(uid uuid, day_cap numeric) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce(sum(l.usd), 0) >= day_cap from public.processing_ledger l
    where l.user_id = uid and l.at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc'
$$;

-- Why the server takes no link now (S1c): the one answer of worker_claim (uid null: the whole server) and of
-- my_processing (an account), the widest first:
--   'paused'     worker_settings.paused, or no settings row (the server makes nothing);
--   'month_cap'  the month's spend reached month_cap_usd, or what is left of it is under video_cap_usd;
--   'day_cap'    (uid given) this account's spend of the day reached account_day_cap_usd;
--   null         none of these (the account's monthly videos are my_processing's used and limit).
create or replace function public.p10_waiting(uid uuid) returns text
language plpgsql stable security definer set search_path = '' as $$
declare s public.worker_settings; spent numeric;
begin
  select * into s from public.worker_settings w where w.id;
  if not found or s.paused then return 'paused'; end if;
  spent := public.p10_month_spent();
  if spent >= s.month_cap_usd or s.month_cap_usd - spent < s.video_cap_usd then return 'month_cap'; end if;
  if uid is not null and public.p10_day_capped(uid, s.account_day_cap_usd) then return 'day_cap'; end if;
  return null;
end $$;

-- May the server take one more link of this account now? Served, no live lease of the account (one link at a time per
-- account: its photo room, its slugs and its free « Redo » are decided by one attempt at a time), under its spend of
-- the day, and under its monthly limit (the first « Redo » of a page that exists is free, so it passes the limit).
create or replace function public.p10_can_claim(uid uuid, p_note text, p_slug text, day_cap numeric) returns boolean
language plpgsql stable security definer set search_path = '' as $$
declare o record;
begin
  if not public.served(uid) then return false; end if;
  if exists (select 1 from public.request_claims k where k.user_id = uid and k.lease_until > now()) then return false; end if;
  if public.p10_day_capped(uid, day_cap) then return false; end if;
  if public.p10_used(uid) < public.p10_limit(uid) then return true; end if;
  select * into o from public.p10_redo_own(uid, p_note, p_slug);
  return o.redo is not null and not exists (select 1 from public.processing_ledger l
    where l.user_id = uid and l.redo = o.redo and l.outcome = 'published');
end $$;

-- The host of a link, lowercased (no port, no user).
create or replace function public.p10_host(p_url text) returns text
language sql immutable security definer set search_path = '' as $$
  select lower(substring(p_url from '^[A-Za-z][A-Za-z0-9+.-]*://(?:[^/?#@]*@)?([^/?#:]+)'))
$$;

-- A link left to the computer: the server never takes it, nor opens a new round on it, nor shows it as an error. Either
-- its last end in the ledger is a final error needs_computer (Codex 2087) or too_long (decision 18; S1c), put back in
-- the queue by « Do it on my computer »; or it is queued with the reason needs_computer or too_long, with or without a
-- ledger row (S1c): the app hands it over with its reason kept, and an older link the Mac's CLI marked needs_computer
-- has no row at all (Codex 4770 on #160). It stays queued, so `rb.py queue` lists it and `rb.py claim` takes it.
-- A last end too_long is enough by itself, whatever its reason (null included: Codex 2260 on #163).
create or replace function public.p10_to_computer(rid uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((select r.status = 'queued' and r.reason in ('needs_computer', 'too_long') from public.requests r
                   where r.id = rid), false)
      or coalesce((select l.outcome = 'too_long' or (l.outcome = 'failed' and l.reason in ('needs_computer', 'too_long'))
                   from public.processing_ledger l
                   where l.request_id = rid and l.glossary_of is null   -- the video's, not a glossary row (Codex 3267 on #161)
                   order by l.at desc, l.attempt limit 1), false)
$$;

-- The next link: p_attempt is the worker's own id for this try (a new uuid each time), p_lease_s the lease (30 s to
-- 30 min), p_skip_hosts the hosts it does not make (« youtube.com » skips www.youtube.com and m.youtube.com too).
-- Answers {ok, request: null, stop?} when there is nothing to take, {ok, request, attempt, lease_until, …} otherwise.
create or replace function public.worker_claim(p_attempt uuid, p_lease_s int, p_skip_hosts text[] default '{}')
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare s public.worker_settings; c public.request_claims; rid uuid; uid uuid; skip text[]; now_ts timestamptz;
  v_stop text; lease int := least(greatest(coalesce(p_lease_s, 600), 30), 1800); busy uuid[] := '{}'; o record; q public.requests;
begin
  perform public.p10_worker_kid();
  if p_attempt is null then raise exception using errcode = '22023', message = 'worker: attempt required'; end if;
  -- one claim at a time for the whole project: the checks below hold until the commit
  perform pg_advisory_xact_lock(hashtext('reelbook worker'), hashtext('claim'));
  now_ts := clock_timestamp();
  -- the same attempt again, read under the lock (a replay sent while the first call was still open waited for it): what
  -- it got the first time while its lease lives and the request shows it; lease_lost once it ended
  select * into c from public.request_claims k where k.attempt = p_attempt;
  if found then
    if c.lease_until > now_ts and exists (select 1 from public.requests r where r.id = c.request_id and r.user_id = c.user_id
                                          and r.status = 'processing' and r.processed_at = c.claimed_at) then
      return public.p10_claim_payload(c.request_id, true);
    end if;
    return jsonb_build_object('ok', false, 'error', 'lease_lost');
  end if;
  if exists (select 1 from public.processing_ledger l where l.attempt = p_attempt) then
    return jsonb_build_object('ok', false, 'error', 'attempt_used');
  end if;
  perform public.p10_sweep();
  select * into s from public.worker_settings w where w.id;
  if not found then return jsonb_build_object('ok', true, 'request', null, 'stop', 'no_settings'); end if;
  -- paused, or the month's spend (with room for one more video): what my_processing says too (S1c)
  v_stop := public.p10_waiting(null);
  if v_stop = 'paused' then return jsonb_build_object('ok', true, 'request', null, 'stop', 'paused'); end if;
  if v_stop = 'month_cap' then
    return jsonb_build_object('ok', true, 'request', null, 'stop', 'month_cap', 'spent_usd', public.p10_month_spent(),
                              'cap_usd', s.month_cap_usd);
  end if;
  -- « Try again » (the app or `rb.py` put back in the queue a link whose round the server ended): a new round, twice at
  -- most per link (goal 6); past that, the link shows the error again. Only for a served account (Codex 2062): a link an
  -- account the server no longer serves put back in the queue is left for the computer (`rb.py queue`), and so is a link
  -- whose last end was needs_computer (Codex 2087: « Do it on my computer » puts it back in the queue for the Mac).
  update public.request_claims k set errored = false, attempts = 0, not_before = null, manual_retries = k.manual_retries + 1
    from public.requests r
    where r.id = k.request_id and r.status = 'queued' and k.lease_until is null
      and (k.errored or k.attempts >= s.max_attempts) and k.manual_retries < 2 and not public.p10_to_computer(k.request_id)
      and public.served(k.user_id);
  update public.requests r set status = 'error', reason = 'other', processed_at = now(),
      note = public.p10_note(r.note, 'Reelbook tried several times and could not make this video. It will not try again: a computer running Reelbook can still make it.')
    from public.request_claims k
    where r.id = k.request_id and r.status = 'queued' and k.lease_until is null
      and (k.errored or k.attempts >= s.max_attempts) and k.manual_retries >= 2 and not public.p10_to_computer(k.request_id)
      and public.served(k.user_id);
  select coalesce(array_agg(lower(btrim(h, ' .'))), '{}') into skip from unnest(coalesce(p_skip_hosts, '{}')) h where btrim(h, ' .') <> '';
  loop
    -- one account after the other: the account whose last claim is the oldest (never claimed: first), then its oldest link
    select r.id, r.user_id into rid, uid from public.requests r
      left join public.request_claims k on k.request_id = r.id
      where r.status = 'queued' and not (r.user_id = any (busy))
        and (k.request_id is null or (not k.errored and k.attempts < s.max_attempts and (k.not_before is null or k.not_before <= now())))
        and not exists (select 1 from unnest(skip) h where public.p10_host(r.url) = h or public.p10_host(r.url) like '%.' || h)
        and not public.p10_to_computer(r.id)   -- a link left to the computer, claimed or not (S1c, Codex 4770 on #160)
        and public.p10_can_claim(r.user_id, r.note, r.slug, s.account_day_cap_usd)
      order by (select max(k2.claimed_at) from public.request_claims k2 where k2.user_id = r.user_id) asc nulls first,
               r.created_at, r.id
      limit 1
      for update of r skip locked;
    if rid is null then return jsonb_build_object('ok', true, 'request', null); end if;
    -- the account's lock (the one of its quota; worker_heartbeat, worker_publish_begin and worker_publish hold it): an
    -- account whose lock is held now is busy and waits for the next claim (Codex 2003: a heartbeat still open). Once
    -- held, the checks run again on what is committed now.
    if pg_try_advisory_xact_lock(hashtext('reelbook quota'), hashtext(uid::text)) then
      select * into q from public.requests r where r.id = rid;
      if public.p10_can_claim(uid, q.note, q.slug, s.account_day_cap_usd) then exit; end if;
    end if;
    busy := busy || uid; rid := null;
  end loop;
  select * into o from public.p10_redo_own(uid, q.note, q.slug);
  insert into public.request_claims as k (request_id, user_id, attempt, claimed_at, lease_until, attempts, not_before, slugs, page_hash)
    values (rid, uid, p_attempt, now_ts, now_ts + make_interval(secs => lease), 1, null, o.sheets,
            case when o.redo is not null then public.p10_page_hash(uid, o.sheets, o.session) end)
    on conflict (request_id) do update set user_id = excluded.user_id, attempt = excluded.attempt,
      claimed_at = excluded.claimed_at, lease_until = excluded.lease_until, attempts = k.attempts + 1,
      not_before = null, slugs = excluded.slugs, errored = false, page_hash = excluded.page_hash;
  update public.requests r set status = 'processing', processed_at = now_ts where r.id = rid;
  return public.p10_claim_payload(rid, false);
end $$;

-- The attempt still holds its request: the request's row locked first, then its claim's; the claim is this attempt's,
-- its lease has not ended (an ended lease never comes back), and the request is as the claim left it (its account,
-- processing, processed_at = claimed_at). Null otherwise. The locks hold until the caller's commit.
create or replace function public.p10_holds(p_request uuid, p_attempt uuid) returns public.request_claims
language plpgsql volatile security definer set search_path = '' as $$
declare c public.request_claims; r public.requests;
begin
  select * into r from public.requests q where q.id = p_request for update;
  select * into c from public.request_claims k where k.request_id = p_request for update;
  if not found or c.attempt is distinct from p_attempt or c.lease_until is null or c.lease_until <= clock_timestamp() then
    return null;
  end if;
  if r.id is null or r.user_id is distinct from c.user_id or r.status is distinct from 'processing'
     or r.processed_at is distinct from c.claimed_at then
    return null;
  end if;
  return c;
end $$;

-- An attempt that no longer holds its request (publish or settle): its lease ended → as the sweep does (the link back to
-- the queue when it still shows the claim, the attempt « expired »); the request changed meanwhile → the attempt « lost »,
-- the link left as it is. The cost is written either way. Answers lease_lost.
create or replace function public.p10_lose(p_request uuid, p_attempt uuid, p_cost jsonb) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare c public.request_claims; v jsonb := '{"ok": false, "error": "lease_lost"}';
begin
  select * into c from public.request_claims k where k.request_id = p_request and k.attempt = p_attempt for update;
  if not found then return '{"ok": false, "error": "bad_attempt"}'::jsonb; end if;   -- never a row without its account
  if c.lease_until is not null and c.lease_until <= clock_timestamp() then
    perform public.p10_expire(c, p_cost);
  else
    update public.request_claims k set lease_until = null where k.request_id = p_request;
    perform public.p10_ledger(p_attempt, c.user_id, p_request, 'lost', null, false, p_cost, null);
  end if;
  update public.processing_ledger l set answer = v where l.attempt = p_attempt and l.answer is null;
  return v;
end $$;

create or replace function public.worker_heartbeat(p_request uuid, p_attempt uuid, p_lease_s int) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare c public.request_claims; t timestamptz := clock_timestamp() + make_interval(secs => least(greatest(coalesce(p_lease_s, 600), 30), 1800));
begin
  perform public.p10_worker_kid();
  if p_attempt is null or p_request is null then raise exception using errcode = '22023', message = 'worker: request and attempt required'; end if;
  c := public.p10_holds(p_request, p_attempt);
  if c.request_id is null then return jsonb_build_object('ok', false, 'error', 'lease_lost'); end if;
  -- the account's lock, as worker_claim takes it (Codex 2003): a claim never runs while a lease of the account is being
  -- renewed; a claim that ran first saw this lease ended, so the lease is checked again once the lock is held
  perform pg_advisory_xact_lock(hashtext('reelbook quota'), hashtext(c.user_id::text));
  if c.lease_until <= clock_timestamp() then return jsonb_build_object('ok', false, 'error', 'lease_lost'); end if;
  t := clock_timestamp() + make_interval(secs => least(greatest(coalesce(p_lease_s, 600), 30), 1800));
  update public.request_claims k set lease_until = t where k.request_id = p_request;
  return jsonb_build_object('ok', true, 'lease_until', t);
end $$;

-- The slugs a publish would take that the account already uses: a sheet of any kind, a session (a sheet and a session
-- never share a slug: « Ready » opens the request's slug), a sheet's note, its practice dates, an item of a session, a
-- notebook's id (the account's, or a built-in one), and with p_photos a photo folder that is not this request's own
-- (worker_slugs); leaving out the page a « Redo » is about (p_own).
create or replace function public.p10_taken(uid uuid, rid uuid, p_slugs text[], p_own text[], p_photos boolean) returns text[]
language sql stable security definer set search_path = '' as $$
  select coalesce(array_agg(distinct x order by x), '{}') from unnest(p_slugs) x
  where not (x = any (coalesce(p_own, '{}')))
    and (exists (select 1 from public.sheets s where s.user_id = uid and s.slug = x)
         or exists (select 1 from public.sessions s where s.user_id = uid and s.slug = x)
         or exists (select 1 from public.notes n where n.user_id = uid and n.slug = x)
         -- a slug still used where the sheet is gone (Codex 2192): its practice dates, an item of a session
         or exists (select 1 from public.practice_log p where p.user_id = uid and p.slug = x)
         or exists (select 1 from public.sessions s, jsonb_array_elements(case when jsonb_typeof(s.items) = 'array' then s.items else '[]' end) i
                    where s.user_id = uid and i->>'slug' = x)
         -- a notebook's id, the account's or a built-in one (Codex 2385): #<id> opens the sheet before the notebook
         or exists (select 1 from public.user_themes t where t.user_id = uid and t.id = x)
         or exists (select 1 from jsonb_array_elements(public.p10_library()) b where b->>'id' = x)
         or (p_photos and exists (select 1 from storage.objects o where o.bucket_id = 'sheets'
                                  and o.name like uid::text || '/' || replace(replace(replace(x, '\', '\\'), '%', '\%'), '_', '\_') || '/%')
             and not exists (select 1 from public.worker_slugs w where w.user_id = uid and w.slug = x and w.request_id = rid)))
$$;

-- Before the photos: the sheet slugs of this publish (new ones free, or this link's own folders from an earlier attempt,
-- or a slug of the « Redo » page), the account's sheet and photo room for p_bytes more, and the beta lock on photos.
-- Accepted, the slugs are reserved for this request and attempt (worker_slugs): only now may the worker write there.
create or replace function public.worker_publish_begin(p_request uuid, p_attempt uuid, p_slugs text[], p_bytes bigint)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare c public.request_claims; r public.requests; o record; taken text[]; lim record; u record; n_new int;
  msg text; hint text;
begin
  perform public.p10_worker_kid();
  if p_attempt is null or p_request is null then raise exception using errcode = '22023', message = 'worker: request and attempt required'; end if;
  if not public.p10_pair(p_request, p_attempt) then return jsonb_build_object('ok', false, 'error', 'bad_attempt'); end if;
  if exists (select 1 from public.processing_ledger l where l.attempt = p_attempt) then return public.p10_answer(p_attempt); end if;
  c := public.p10_holds(p_request, p_attempt);
  if c.request_id is null then return jsonb_build_object('ok', false, 'error', 'lease_lost'); end if;
  perform pg_advisory_xact_lock(hashtext('reelbook quota'), hashtext(c.user_id::text));
  if c.lease_until <= clock_timestamp() then return jsonb_build_object('ok', false, 'error', 'lease_lost'); end if;
  select * into r from public.requests q where q.id = p_request;
  select * into o from public.p10_redo_own(c.user_id, r.note, r.slug);
  -- a « Redo » whose page is gone, or changed, since the claim (Codex 2339): nothing is written there; worker_publish
  -- checks it again under the page's locks
  if c.page_hash is not null and (o.redo is null or public.p10_page_hash(c.user_id, o.sheets, o.session) is distinct from c.page_hash) then
    return jsonb_build_object('ok', false, 'error', 'stale_page');
  end if;
  if p_slugs is null or cardinality(p_slugs) not between 1 and 30 or p_bytes is null or p_bytes < 0
     or exists (select 1 from unnest(p_slugs) x where not public.p10_slug_ok(x, o.sheets)) then
    return jsonb_build_object('ok', false, 'error', 'bad_slugs');
  end if;
  -- a folder Storage refuses as a key (Codex 1865: an older slug « équilibre »): no photo can go there. Its sheet can
  -- still be rewritten without new photos (worker_publish takes a Redo sheet that brings none without a begin).
  if exists (select 1 from unnest(p_slugs) x where not public.p10_storage_ok(x)) then
    return jsonb_build_object('ok', false, 'error', 'bad_slug',
      'slugs', (select jsonb_agg(distinct x) from unnest(p_slugs) x where not public.p10_storage_ok(x)));
  end if;
  taken := public.p10_taken(c.user_id, p_request, p_slugs, o.sheets, true);
  if cardinality(taken) > 0 then return jsonb_build_object('ok', false, 'error', 'slug_taken', 'slugs', taken); end if;
  select * into lim from public.quota_limits(c.user_id);
  select * into u from public.quota_usage(c.user_id);
  select count(*) into n_new from unnest(p_slugs) x
    where not exists (select 1 from public.sheets s where s.user_id = c.user_id and s.slug = x);
  if u.sheets + n_new > lim.max_sheets then
    return jsonb_build_object('ok', false, 'error', 'quota', 'message', format('quota: %s sheets', lim.max_sheets));
  end if;
  if u.storage_bytes + p_bytes > lim.max_storage_mb::bigint * 1048576 then
    return jsonb_build_object('ok', false, 'error', 'quota', 'message', format('quota: %s MB of photos', lim.max_storage_mb));
  end if;
  begin
    perform public.beta_upload_ok(c.user_id);
  exception when sqlstate 'P0001' then
    get stacked diagnostics msg = message_text, hint = pg_exception_hint;
    return jsonb_build_object('ok', false, 'error', 'photo_lock', 'message', msg, 'hint', hint);
  end;
  insert into public.worker_slugs as w (user_id, slug, request_id, attempt)
    select distinct c.user_id, x, p_request, p_attempt from unnest(p_slugs) x
    on conflict (user_id, slug) do update set request_id = excluded.request_id, attempt = excluded.attempt, declared_at = now();
  update public.request_claims k set slugs = (select array_agg(distinct x) from unnest(k.slugs || p_slugs) x) where k.request_id = p_request;
  return jsonb_build_object('ok', true, 'slugs', to_jsonb(p_slugs));
end $$;

-- The storage read check: <uid>/<slug>/img/<file> of a live lease of that account (the request as the claim left it),
-- a folder that lease may read (the « Redo » page's from the claim on, the declared ones), not a sheet of the account
-- now unless it is the page of that request's « Redo ».
create or replace function public.worker_holds(p_name text) returns boolean
language plpgsql stable security definer set search_path = '' as $$
declare v_uid uuid; v_slug text;
begin
  begin
    perform public.p10_worker_kid();
  exception when insufficient_privilege then
    return false;
  end;
  if p_name is null or p_name !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[^/]+/img/[A-Za-z0-9_-][A-Za-z0-9._-]*$' then
    return false;
  end if;
  v_uid := split_part(p_name, '/', 1)::uuid;
  v_slug := split_part(p_name, '/', 2);
  return exists (
    select 1 from public.request_claims k join public.requests r on r.id = k.request_id
      cross join lateral public.p10_redo_own(v_uid, r.note, r.slug) o
    where k.user_id = v_uid and k.lease_until > now() and v_slug = any (k.slugs)
      and r.status = 'processing' and r.processed_at = k.claimed_at and r.user_id = k.user_id
      and public.p10_slug_ok(v_slug, o.sheets)
      and (not exists (select 1 from public.sheets s where s.user_id = v_uid and s.slug = v_slug) or v_slug = any (o.sheets)));
end $$;

-- The storage insert and update check: <uid>/<slug>/img/<file> of a live lease of that account, in a folder a
-- worker_publish_begin of this very attempt accepted (worker_slugs), and only a name of this attempt, in every folder:
-- « <the attempt's whole uuid>-<file> » (Codex 2253). A file the computer or the app wrote (img/1.jpg), a photo a page
-- shows, or a file of another attempt is never written over; worker_publish switches the page to the new names.
create or replace function public.worker_may_write(p_name text) returns boolean
language plpgsql stable security definer set search_path = '' as $$
declare v_uid uuid; v_slug text; v_file text;
begin
  begin
    perform public.p10_worker_kid();
  exception when insufficient_privilege then
    return false;
  end;
  if p_name is null or p_name !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[^/]+/img/[A-Za-z0-9_-][A-Za-z0-9._-]*$' then
    return false;
  end if;
  v_uid := split_part(p_name, '/', 1)::uuid;
  v_slug := split_part(p_name, '/', 2);
  v_file := split_part(p_name, '/', 4);
  return exists (
    select 1 from public.request_claims k join public.requests r on r.id = k.request_id
      join public.worker_slugs w on w.user_id = k.user_id and w.slug = v_slug and w.request_id = k.request_id and w.attempt = k.attempt
      cross join lateral public.p10_redo_own(v_uid, r.note, r.slug) o
    where k.user_id = v_uid and k.lease_until > now()
      and r.status = 'processing' and r.processed_at = k.claimed_at and r.user_id = k.user_id
      and public.p10_slug_ok(v_slug, o.sheets)
      and (not exists (select 1 from public.sheets s where s.user_id = v_uid and s.slug = v_slug) or v_slug = any (o.sheets))
      and length(v_file) > 37 and left(v_file, 37) = k.attempt::text || '-');
end $$;

-- The publish, in one piece. p_doc: {"sheets": [{slug, theme, group, title, summary, duration, thumbnail, source,
-- html, search_text, tags}], "session": {slug, theme, title, format, why, key_points, source, thumbnail, items} or
-- absent}. Every sheet slug was reserved by a worker_publish_begin of this attempt (a sheet of the « Redo » page that
-- brings no new photo may skip it). Only the page of this request's « Redo » is written over, never a sheet of its
-- session from another video (read-only: it may stay in the items); every other sheet and the session are new: a slug
-- the account uses (p10_taken), or one an app or the computer takes during this publish, refuses the whole publish
-- (slug_taken). A new sheet's card (thumbnail) is one of this attempt's photos. The share marks of a source (share*)
-- are the backend's: the worker's are dropped, a « Redo » keeps the row's.
-- The request is closed (done, its slug: the session's, or the sheet's) and its cost written; it counts as a video
-- unless it is the first « Redo » of a page that exists, published over that page. Answers {ok, outcome: 'published',
-- counted, slug, used, limit} (kept with the attempt for a replay) or {ok: false, error}.
-- A session only (S1c, Codex pass 3 on #162): the « Redo » of a session may publish "sheets": [] with that session
-- (its title, order, doses…) when every item it names is in the page's read_only (exercises from other videos): the
-- session is updated, no sheet is written, and a session thumbnail left out keeps the one it has. On a « Redo » with
-- sheets too, a thumbnail left out keeps the cover, but one of a rewritten sheet whose new version no longer shows it.
-- A session thumbnail sent as "" empties the cover (the first exercise's photo shows), sheets or not.
create or replace function public.worker_publish(p_request uuid, p_attempt uuid, p_doc jsonb, p_cost jsonb default '{}')
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare c public.request_claims; r public.requests; o record; sh jsonb; ses jsonb; slugs text[]; taken text[];
  themes text[]; counted boolean; main text; msg text; thumb text; n_new int; n int; v_redo text; v_ans jsonb;
  v_ro text[]; v_decl text[]; v_e jsonb; sh2 jsonb := '[]'; v_prev public.sheets; v_old text[]; v_new text[]; v_thumb text;
  v_mine text;   -- a card of this attempt: img/<attempt uuid>-<file>
  v_wrote jsonb;   -- the sheets written: {slug: {id, updated_at}} (S1b)
  v_img text := '(^|[^A-Za-z0-9_.-])img/(?!' || p_attempt::text || '-)';
begin
  perform public.p10_worker_kid();
  if p_attempt is null or p_request is null then raise exception using errcode = '22023', message = 'worker: request and attempt required'; end if;
  v_mine := '^img/' || p_attempt::text || '-[A-Za-z0-9._-]+$';
  if not public.p10_pair(p_request, p_attempt) then return jsonb_build_object('ok', false, 'error', 'bad_attempt'); end if;
  if exists (select 1 from public.processing_ledger l where l.attempt = p_attempt) then
    perform public.p10_ledger(p_attempt, null, p_request, 'lost', null, false, p_cost, null);   -- a late cost, once
    return public.p10_answer(p_attempt);
  end if;
  c := public.p10_holds(p_request, p_attempt);
  -- after the locks: an answer written meanwhile (this attempt's, or the sweep's); its late cost, once (Codex 2279)
  if exists (select 1 from public.processing_ledger l where l.attempt = p_attempt) then
    perform public.p10_ledger(p_attempt, null, p_request, 'lost', null, false, p_cost, null);
    return public.p10_answer(p_attempt);
  end if;
  if c.request_id is null then return public.p10_lose(p_request, p_attempt, p_cost); end if;
  perform pg_advisory_xact_lock(hashtext('reelbook quota'), hashtext(c.user_id::text));
  if c.lease_until <= clock_timestamp() then return public.p10_lose(p_request, p_attempt, p_cost); end if;
  select * into r from public.requests q where q.id = p_request;
  select * into o from public.p10_redo_own(c.user_id, r.note, r.slug);
  v_ro := public.p10_redo_others(c.user_id, r.note, r.slug);
  -- a « Redo » writes over its page only as the claim handed it (Codex 2339): the page's rows locked, then compared with
  -- request_claims.page_hash; a page changed since (by the computer, the app), made since, or gone since (the claim
  -- kept a version, the page is no more: nothing is made again in its place) answers stale_page
  if c.page_hash is not null and o.redo is null then
    return jsonb_build_object('ok', false, 'error', 'stale_page');
  end if;
  if o.redo is not null then
    perform 1 from public.sheets s where s.user_id = c.user_id and s.slug = any (o.sheets) order by s.slug for update;
    perform 1 from public.sessions s where s.user_id = c.user_id and s.slug = o.session for update;
    if public.p10_page_hash(c.user_id, o.sheets, o.session) is distinct from c.page_hash then
      return jsonb_build_object('ok', false, 'error', 'stale_page');
    end if;
  end if;
  -- the document
  sh := case when jsonb_typeof(p_doc->'sheets') = 'array' then p_doc->'sheets' end;
  ses := case when jsonb_typeof(p_doc->'session') = 'object' then p_doc->'session' end;
  if sh is null or (p_doc ? 'session' and jsonb_typeof(p_doc->'session') <> 'null' and ses is null)
     -- no sheet: only the session of this request's « Redo » (S1c); its items are checked below (written or read-only)
     or jsonb_array_length(sh) not between (case when o.session is not null and ses->>'slug' is not distinct from o.session
                                                 then 0 else 1 end) and 30
     or exists (select 1 from jsonb_array_elements(sh) e where jsonb_typeof(e) <> 'object'
                or jsonb_typeof(e->'slug') is distinct from 'string' or not public.p10_slug_ok(e->>'slug', o.sheets)
                or coalesce(e->>'kind', 'sheet') <> 'sheet'
                or coalesce(e->>'theme', '') = '' or coalesce(e->>'group', '') = '' or coalesce(e->>'title', '') = ''
                or coalesce(e->>'html', '') = '' or length(e->>'html') > 1000000
                -- a new sheet shows this attempt's photos only, and its card one of them (Codex 2412); a sheet of the
                -- Redo page is checked below
                or (not ((e->>'slug') = any (o.sheets)) and ((e->>'html') ~ v_img or coalesce(e->>'thumbnail', '') !~ v_mine))
                or (e ? 'source' and jsonb_typeof(e->'source') <> 'object') or (e ? 'tags' and jsonb_typeof(e->'tags') <> 'object')) then
    return jsonb_build_object('ok', false, 'error', 'bad_doc');
  end if;
  if exists (select 1 from jsonb_array_elements(sh) x where (x->>'slug') = any (v_ro)) then
    return jsonb_build_object('ok', false, 'error', 'bad_doc', 'message', 'a sheet of the session from another video is read-only');
  end if;
  select coalesce(array_agg(x->>'slug'), '{}') into slugs from jsonb_array_elements(sh) x;
  select coalesce(array_agg(w.slug), '{}') into v_decl from public.worker_slugs w
    where w.user_id = c.user_id and w.request_id = p_request and w.attempt = p_attempt;
  -- every sheet slug declared by this attempt's begin; a sheet of the Redo page that brings no new photo may skip it
  -- (Codex 1865: its folder may be one Storage refuses)
  if (select count(distinct x) from unnest(slugs) x) <> cardinality(slugs)
     or exists (select 1 from unnest(slugs) x where not (x = any (v_decl)) and not (x = any (o.sheets))) then
    return jsonb_build_object('ok', false, 'error', 'bad_doc', 'message', 'every sheet slug is declared once (worker_publish_begin)');
  end if;
  -- the photos of a sheet of the Redo page (Codex 2412, 1865): its html shows this attempt's new photos or the ones its
  -- published version shows (or its card); new photos only in a folder this attempt's begin accepted; its card is a
  -- photo of the version published now: a new one, one the html still shows, or the one it has when the photos are
  -- the same as before. A card left out is the one it has, under the same rule.
  for v_e in select x from jsonb_array_elements(sh) x loop
    if (v_e->>'slug') = any (o.sheets) then
      select * into v_prev from public.sheets s where s.user_id = c.user_id and s.slug = v_e->>'slug';
      v_old := public.p10_imgs(v_prev.html);
      v_new := public.p10_imgs(v_e->>'html');
      v_thumb := coalesce(nullif(v_e->>'thumbnail', ''), v_prev.thumbnail, '');
      if exists (select 1 from unnest(v_new) x where left(x, 37) is distinct from p_attempt::text || '-'
                 and not (x = any (v_old || case when v_prev.thumbnail like 'img/%' then array[substr(v_prev.thumbnail, 5)] else '{}' end)))
         or (not ((v_e->>'slug') = any (v_decl)) and (v_thumb ~ v_mine or exists (select 1 from unnest(v_new) x where left(x, 37) = p_attempt::text || '-')))
         or not (v_thumb ~ v_mine or (v_thumb like 'img/%' and substr(v_thumb, 5) = any (v_new))
                 or (v_thumb = coalesce(v_prev.thumbnail, '') and v_new @> v_old and v_new <@ v_old)) then
        return jsonb_build_object('ok', false, 'error', 'bad_doc', 'message', 'the photos of ' || (v_e->>'slug'));
      end if;
      v_e := v_e || jsonb_build_object('thumbnail', v_thumb);
    end if;
    sh2 := sh2 || jsonb_build_array(v_e);
  end loop;
  sh := sh2;
  if ses is not null and (jsonb_typeof(ses->'slug') is distinct from 'string'
      or not public.p10_slug_ok(ses->>'slug', case when o.session is not null then array[o.session] else '{}' end)
      or ses->>'slug' = any (slugs) or coalesce(ses->>'theme', '') = '' or coalesce(ses->>'title', '') = ''
      or jsonb_typeof(ses->'items') is distinct from 'array' or jsonb_array_length(ses->'items') = 0
      or exists (select 1 from jsonb_array_elements(ses->'items') i where jsonb_typeof(i) <> 'object'
                 or jsonb_typeof(i->'slug') is distinct from 'string' or not ((i->>'slug') = any (slugs || v_ro)))
      or (ses ? 'key_points' and jsonb_typeof(ses->'key_points') <> 'array')
      or (ses ? 'source' and jsonb_typeof(ses->'source') <> 'object')
      or (coalesce(ses->>'thumbnail', '') <> '' and not (cardinality(string_to_array(ses->>'thumbnail', '/')) = 3
          and split_part(ses->>'thumbnail', '/', 1) = any (slugs) and split_part(ses->>'thumbnail', '/', 1) = any (v_decl)
          and split_part(ses->>'thumbnail', '/', 2) = 'img'
          and split_part(ses->>'thumbnail', '/', 3) ~ ('^' || p_attempt::text || '-[A-Za-z0-9._-]+$')))) then
    return jsonb_build_object('ok', false, 'error', 'bad_doc', 'message', 'session');
  end if;
  -- notebooks: the account's (an account with none takes any, as rb.py)
  select coalesce(array_agg(t.id), '{}') into themes from public.user_themes t where t.user_id = c.user_id;
  if cardinality(themes) > 0 and exists (select 1 from jsonb_array_elements(sh) e where not ((e->>'theme') = any (themes))
                                         union all select 1 where ses is not null and not ((ses->>'theme') = any (themes))) then
    return jsonb_build_object('ok', false, 'error', 'unknown_theme');
  end if;
  -- the slug guard (P10 debt R): new slugs only, but the page of this request's « Redo »
  taken := public.p10_taken(c.user_id, p_request, slugs, o.sheets, false);
  if ses is not null and ses->>'slug' is distinct from o.session
     and (exists (select 1 from public.sessions s where s.user_id = c.user_id and s.slug = ses->>'slug')
          or exists (select 1 from public.sheets s where s.user_id = c.user_id and s.slug = ses->>'slug')
          or exists (select 1 from public.notes n where n.user_id = c.user_id and n.slug ~ '^session/[^/]+(/[1-9][0-9]*)?$'
                     and split_part(n.slug, '/', 2) = ses->>'slug')
          or exists (select 1 from public.practice_log l where l.user_id = c.user_id and l.slug ~ '^session/[^/]+(/[1-9][0-9]*)?$'
                     and split_part(l.slug, '/', 2) = ses->>'slug')
          or exists (select 1 from public.user_themes t where t.user_id = c.user_id and t.id = ses->>'slug')
          or exists (select 1 from jsonb_array_elements(public.p10_library()) b where b->>'id' = ses->>'slug')) then
    taken := taken || ('session/' || (ses->>'slug'));
  end if;
  if cardinality(taken) > 0 then return jsonb_build_object('ok', false, 'error', 'slug_taken', 'slugs', to_jsonb(taken)); end if;
  begin
    -- the « Redo » page: written over
    insert into public.sheets as s (user_id, slug, kind, theme, "group", title, summary, duration, thumbnail, source,
                                    html, search_text, tags)
      select c.user_id, e->>'slug', 'sheet', e->>'theme', e->>'group', e->>'title', coalesce(e->>'summary', ''),
             coalesce(e->>'duration', ''), coalesce(nullif(e->>'thumbnail', ''), 'img/thumb.jpg'),
             public.p10_source(e->'source', null), e->>'html', left(coalesce(e->>'search_text', ''), 4000), coalesce(e->'tags', '{}')
      from jsonb_array_elements(sh) e where (e->>'slug') = any (o.sheets)
      on conflict (user_id, slug) do update set kind = excluded.kind, theme = excluded.theme, "group" = excluded."group",
        title = excluded.title, summary = excluded.summary, duration = excluded.duration, thumbnail = excluded.thumbnail,
        source = public.p10_source(excluded.source, s.source), html = excluded.html, search_text = excluded.search_text,
        tags = case when (select e2 ? 'tags' from jsonb_array_elements(sh) e2 where e2->>'slug' = excluded.slug) then excluded.tags else s.tags end,
        updated_at = now();
    -- every other sheet: new, or nothing of this publish is kept
    select count(*) into n_new from jsonb_array_elements(sh) e where not ((e->>'slug') = any (o.sheets));
    insert into public.sheets (user_id, slug, kind, theme, "group", title, summary, duration, thumbnail, source,
                               html, search_text, tags)
      select c.user_id, e->>'slug', 'sheet', e->>'theme', e->>'group', e->>'title', coalesce(e->>'summary', ''),
             coalesce(e->>'duration', ''), coalesce(nullif(e->>'thumbnail', ''), 'img/thumb.jpg'),
             public.p10_source(e->'source', null), e->>'html', left(coalesce(e->>'search_text', ''), 4000), coalesce(e->'tags', '{}')
      from jsonb_array_elements(sh) e where not ((e->>'slug') = any (o.sheets))
      on conflict (user_id, slug) do nothing;
    get diagnostics n = row_count;
    if n <> n_new then raise exception using errcode = 'RB409', message = 'worker: a sheet slug was taken during the publish'; end if;
    if ses is not null then
      thumb := case when coalesce(ses->>'thumbnail', '') <> '' then c.user_id::text || '/' || (ses->>'thumbnail') else '' end;
      if ses->>'slug' is not distinct from o.session then
        -- the session's « Redo »: only what the document sends replaces the row's (Codex 2717 on #163); source key by key,
        -- so an omitted or partial source keeps its url, and the share marks are the row's (p10_source); an old source
        -- that is not an object is read as {} (Codex 2721, pass 2). A thumbnail sent replaces the cover; one left out
        -- keeps it, unless it is a photo of a sheet this publish rewrites that the new version (html or card) no longer
        -- shows: then it is emptied (Codex 2722, pass 2); one sent as "" empties it (Codex 2727, pass 3)
        update public.sessions s set theme = ses->>'theme', title = ses->>'title', format = coalesce(ses->>'format', s.format),
            why = coalesce(ses->>'why', s.why), key_points = coalesce(ses->'key_points', s.key_points),
            source = case when jsonb_typeof(s.source) = 'object' then s.source else '{}'::jsonb end
                     || public.p10_source(ses->'source', s.source),
            thumbnail = case when thumb <> '' then thumb
                             when ses->>'thumbnail' = '' then ''
                             when exists (select 1 from jsonb_array_elements(sh) e
                                          where (e->>'slug') = any (o.sheets)
                                            and left(coalesce(s.thumbnail, ''), length(c.user_id::text || '/' || (e->>'slug') || '/img/'))
                                                = c.user_id::text || '/' || (e->>'slug') || '/img/'
                                            and not (substr(s.thumbnail, length(c.user_id::text || '/' || (e->>'slug') || '/img/') + 1)
                                                     = any (public.p10_imgs(e->>'html')
                                                            || case when e->>'thumbnail' like 'img/%' then array[substr(e->>'thumbnail', 5)]
                                                                    else '{}' end))) then ''
                             else s.thumbnail end,
            items = ses->'items'
          where s.user_id = c.user_id and s.slug = o.session;
        get diagnostics n = row_count;
      else
        insert into public.sessions (user_id, slug, theme, title, format, why, key_points, source, origin, thumbnail, items)
          values (c.user_id, ses->>'slug', ses->>'theme', ses->>'title', coalesce(ses->>'format', ''), coalesce(ses->>'why', ''),
                  coalesce(ses->'key_points', '[]'), public.p10_source(ses->'source', null), 'video', thumb, ses->'items')
          on conflict (user_id, slug) do nothing;
        get diagnostics n = row_count;
      end if;
      if n <> 1 then raise exception using errcode = 'RB409', message = 'worker: the session slug was taken during the publish'; end if;
    end if;
  exception
    when sqlstate 'RB409' then
      return jsonb_build_object('ok', false, 'error', 'slug_taken', 'slugs', '[]'::jsonb, 'message', sqlerrm);
    when sqlstate 'P0001' then
      get stacked diagnostics msg = message_text;
      return jsonb_build_object('ok', false, 'error', 'quota', 'message', msg);
  end;
  main := coalesce(ses->>'slug', slugs[1]);
  -- the « Redo » that rewrote its own page (the session, or the sheet) is the one that may be free
  v_redo := case when o.redo is not null and (case when o.session is not null then ses->>'slug' is not distinct from o.session
                                                   else o.redo = any (slugs) end) then o.redo end;
  counted := coalesce((p_cost->>'kind'), 'video') <> 'glossary' and (v_redo is null or exists (
    select 1 from public.processing_ledger l where l.user_id = c.user_id and l.redo = v_redo and l.outcome = 'published'));
  update public.requests q set status = 'done', slug = main, processed_at = now() where q.id = p_request;
  update public.request_claims k set lease_until = null where k.request_id = p_request;
  perform public.p10_ledger(p_attempt, c.user_id, p_request, 'published', null, counted, p_cost, v_redo);
  -- the sheets this publish wrote, each with its identity and its version, and their notebooks: the only ones its
  -- glossary pass may write on (S1b, Codex 3259, 3002 on #161); the versions go back to the worker (sheets), which
  -- sends them in its pass's "checked" (Codex 3023 on #161)
  v_wrote := (select coalesce(jsonb_object_agg(s.slug, jsonb_build_object('id', s.id, 'updated_at', s.updated_at)), '{}')
                from public.sheets s where s.user_id = c.user_id and s.slug = any (slugs));
  v_ans := jsonb_build_object('ok', true, 'outcome', 'published', 'counted', counted, 'slug', main,
                              'used', public.p10_used(c.user_id), 'limit', public.p10_limit(c.user_id),
                              'sheets', (select coalesce(jsonb_agg(jsonb_build_object('slug', x.key, 'updated_at', x.value->'updated_at')
                                                                   order by x.key), '[]') from jsonb_each(v_wrote) x));
  update public.processing_ledger l set answer = v_ans, wrote_sheets = v_wrote,
      wrote_themes = array(select distinct e->>'theme' from jsonb_array_elements(sh) e order by 1)
    where l.attempt = p_attempt;
  return v_ans;
end $$;

-- Any other end of an attempt. p_outcome:
--   error     the request shows the error: status error, p_reason (requests.reason), p_note;
--   too_long  the same with the reason too_long (decision 18: refused before the download);
--   retry     back to the queue with p_reason (« We're retrying »), not claimed again for p_retry_s seconds; when the
--             round is spent (worker_settings.max_attempts claims), the error instead: reason other, a clear note;
--   release   back to the queue as it was (a worker that stops), not counted as a claim, after p_retry_s seconds.
-- A « Redo: » first line of the note is kept first, as `rb.py error` keeps it. Never counted as a video.
create or replace function public.worker_settle(p_request uuid, p_attempt uuid, p_outcome text, p_reason text,
  p_note text, p_retry_s int, p_cost jsonb default '{}') returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare c public.request_claims; r public.requests; v_note text; v_spent boolean; v_out text; v_ans jsonb;
  v_wait interval := make_interval(secs => least(greatest(coalesce(p_retry_s, 0), 0), 86400));
  v_reason text := case when p_outcome = 'too_long' then 'too_long' else p_reason end;
begin
  perform public.p10_worker_kid();
  if p_attempt is null or p_request is null then raise exception using errcode = '22023', message = 'worker: request and attempt required'; end if;
  if p_outcome is null or p_outcome not in ('error', 'too_long', 'retry', 'release') then
    raise exception using errcode = '22023', message = 'worker: outcome is error, too_long, retry or release';
  end if;
  if p_outcome in ('error', 'retry') and v_reason is null then
    raise exception using errcode = '22023', message = 'worker: a reason is required';
  end if;
  if not public.p10_pair(p_request, p_attempt) then return jsonb_build_object('ok', false, 'error', 'bad_attempt'); end if;
  if exists (select 1 from public.processing_ledger l where l.attempt = p_attempt) then
    perform public.p10_ledger(p_attempt, null, p_request, 'lost', null, false, p_cost, null);   -- a late cost, once
    return public.p10_answer(p_attempt);
  end if;
  c := public.p10_holds(p_request, p_attempt);
  if exists (select 1 from public.processing_ledger l where l.attempt = p_attempt) then   -- Codex 2279, as worker_publish
    perform public.p10_ledger(p_attempt, null, p_request, 'lost', null, false, p_cost, null);
    return public.p10_answer(p_attempt);
  end if;
  if c.request_id is null then return public.p10_lose(p_request, p_attempt, p_cost); end if;
  select * into r from public.requests q where q.id = p_request;
  v_spent := p_outcome = 'retry' and c.attempts >= coalesce((select w.max_attempts from public.worker_settings w where w.id), 4);
  v_note := case when p_note is null then r.note else public.p10_note(r.note, p_note) end;
  if p_outcome in ('error', 'too_long') or v_spent then
    -- a final error never shows a reason the app reads as « We're retrying » with hosted processing (app/index.html,
    -- RETRYING: fetch_blocked, processing_failed, daily_cap): those become other, whose fix says the note and offers
    -- « Try again » (Codex 2428); the ledger keeps the worker's reason
    update public.requests q set status = 'error', processed_at = now(),
        reason = case when v_spent or v_reason in ('fetch_blocked', 'processing_failed', 'daily_cap') then 'other' else v_reason end,
        note = case when v_spent then public.p10_note(r.note, 'Reelbook tried several times and could not make this video.') else v_note end
      where q.id = p_request;
  elsif p_outcome = 'retry' then
    update public.requests q set status = 'queued', reason = v_reason, note = v_note, processed_at = null where q.id = p_request;
  else
    update public.requests q set status = 'queued', processed_at = null where q.id = p_request;
  end if;
  update public.request_claims k set lease_until = null,
    not_before = case when p_outcome in ('retry', 'release') and not v_spent then now() + v_wait end,
    attempts = case when p_outcome = 'release' then greatest(k.attempts - 1, 0) else k.attempts end,
    errored = p_outcome in ('error', 'too_long') or v_spent
    where k.request_id = p_request;
  v_out := case when p_outcome = 'error' or v_spent then 'failed' when p_outcome = 'release' then 'released' else p_outcome end;
  perform public.p10_ledger(p_attempt, c.user_id, p_request, v_out, case when v_spent then 'other' else v_reason end, false, p_cost, null);
  v_ans := jsonb_build_object('ok', true, 'outcome', v_out, 'counted', false) || case when v_spent then '{"spent": true}'::jsonb else '{}' end;
  update public.processing_ledger l set answer = v_ans where l.attempt = p_attempt;
  return v_ans;
end $$;

-- The title of a notebook as `rb.py` (_slugify) and app/index.html (slugify) make its id: accents dropped, lowercase,
-- every run of characters outside [a-z0-9] one « - », trimmed of « - », 40 characters at most.
create or replace function public.p10_slugify(x text) returns text
language sql immutable security definer set search_path = '' as $$
  select left(btrim(regexp_replace(lower(regexp_replace(normalize(x, NFD), '[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2f]', '', 'g')), '[^a-z0-9]+', '-', 'g'), '-'), 40)
$$;

-- A notebook for the account of a live lease (Codex 2317), with the rules of `rb.py add-theme`: p_theme {"id": "<id>"}
-- adds a built-in notebook of app/config.js (its title and groups: the copy below, which tests/p10-worker-schema.test.cjs
-- checks against the file); {"title", "description"} adds a notebook of the account's own: id custom-<the title
-- slugified>, a description of 30 characters or more, never a built-in notebook's id or title (error builtin, with the
-- id to add instead). An account with no notebook yet gets none (no_themes: the app makes the default ones on its first
-- visit, and a first row written here would cancel them). A notebook the account has already is answered as it is
-- (added false). The schema has no cap on notebooks. Answers {ok, added, theme: {id, title, description, groups,
-- builtin}} or {ok: false, error: 'bad_attempt' | 'lease_lost' | 'bad_theme' (+message) | 'builtin' (+id) | 'no_themes'}.
create or replace function public.worker_add_theme(p_request uuid, p_attempt uuid, p_theme jsonb) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare c public.request_claims; t public.user_themes; e jsonb; v_added boolean; v_builtin boolean; v_slug text;
  v_id text; v_title text; v_desc text := ''; v_groups jsonb := '[]';
  j jsonb := case when jsonb_typeof(p_theme) = 'object' then p_theme else '{}'::jsonb end;
  lib jsonb := public.p10_library();
begin
  perform public.p10_worker_kid();
  if p_attempt is null or p_request is null then raise exception using errcode = '22023', message = 'worker: request and attempt required'; end if;
  if not public.p10_pair(p_request, p_attempt) then return jsonb_build_object('ok', false, 'error', 'bad_attempt'); end if;
  c := public.p10_holds(p_request, p_attempt);
  if c.request_id is null then return jsonb_build_object('ok', false, 'error', 'lease_lost'); end if;
  if jsonb_typeof(j->'id') = 'string' and not (j ? 'title') and not (j ? 'description') then
    select x into e from jsonb_array_elements(lib) x where x->>'id' = j->>'id';
    if e is null then
      return jsonb_build_object('ok', false, 'error', 'bad_theme',
        'message', format('%s is not a built-in notebook; a notebook of your own: title and description', left(j->>'id', 80)));
    end if;
    v_id := e->>'id'; v_title := e->>'title'; v_groups := e->'groups'; v_builtin := true;
  elsif not (j ? 'id') and jsonb_typeof(j->'title') = 'string' and jsonb_typeof(j->'description') = 'string' then
    v_title := regexp_replace(j->>'title', '^\s+|\s+$', '', 'g');
    v_desc := regexp_replace(j->>'description', '^\s+|\s+$', '', 'g');
    if v_title = '' or char_length(v_title) > 200 or char_length(v_desc) > 4000 then
      return jsonb_build_object('ok', false, 'error', 'bad_theme', 'message', 'a title (200 characters at most) and a description');
    end if;
    if char_length(v_desc) < 30 then
      return jsonb_build_object('ok', false, 'error', 'bad_theme',
        'message', 'the description needs at least 30 characters: say what belongs in this notebook');
    end if;
    v_slug := public.p10_slugify(v_title);
    select x into e from jsonb_array_elements(lib) x where v_slug in (x->>'id', public.p10_slugify(x->>'title'));
    if e is not null then return jsonb_build_object('ok', false, 'error', 'builtin', 'id', e->>'id'); end if;
    v_id := 'custom-' || coalesce(nullif(v_slug, ''), to_hex(extract(epoch from now())::bigint));
    v_builtin := false;
  else
    return jsonb_build_object('ok', false, 'error', 'bad_theme', 'message', 'p_theme is {"id": "<built-in id>"} or {"title", "description"}');
  end if;
  if not exists (select 1 from public.user_themes u where u.user_id = c.user_id) then
    return jsonb_build_object('ok', false, 'error', 'no_themes');
  end if;
  insert into public.user_themes (user_id, id, title, description, groups, builtin, position)
    values (c.user_id, v_id, v_title, v_desc, v_groups, v_builtin,
            (select coalesce(max(u.position), 0) + 1 from public.user_themes u where u.user_id = c.user_id))
    on conflict (user_id, id) do nothing;
  v_added := found;
  select * into t from public.user_themes u where u.user_id = c.user_id and u.id = v_id;
  return jsonb_build_object('ok', true, 'added', v_added, 'theme', jsonb_build_object('id', t.id, 'title', t.title,
    'description', t.description, 'groups', t.groups, 'builtin', t.builtin));
end $$;

-- For the app: is this account served, its videos counted this month, its limit, and when the count starts again.
-- S1c: waiting, why the server takes none of its links now ('paused', 'month_cap', 'day_cap' or null: p10_waiting,
-- what worker_claim reads); caps, what this backend knows how to do: 'too_long_handover' (a too_long link handed to the
-- computer stays there, p10_to_computer). Null when signed out.
create or replace function public.my_processing() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('served', public.served(auth.uid()), 'used', public.p10_used(auth.uid()),
    'limit', public.p10_limit(auth.uid()),
    'resets_at', to_char(date_trunc('month', now() at time zone 'utc') + interval '1 month', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    'waiting', public.p10_waiting(auth.uid()), 'caps', jsonb_build_array('too_long_handover'))
  where auth.uid() is not null
$$;

-- « Send feedback »: a text (1 to 4 000 characters), an optional screenshot, the app's context. 3 an hour and 10 a day
-- per account at most (« feedback: too many », try later). Answers the new row's id.
create or replace function public.send_feedback(p_body text, p_shot text default null, p_context jsonb default '{}')
returns uuid
language plpgsql volatile security definer set search_path = '' as $$
declare v_uid uuid := auth.uid(); v_id uuid; v_body text := btrim(coalesce(p_body, ''));
begin
  if v_uid is null then raise exception using errcode = '42501', message = 'feedback: sign in first'; end if;
  if char_length(v_body) not between 1 and 4000 then raise exception using errcode = 'P0001', message = 'feedback: text'; end if;
  if p_shot is not null and (char_length(p_shot) > 1400000 or p_shot !~ '^data:image/(jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$') then
    raise exception using errcode = 'P0001', message = 'feedback: screenshot';
  end if;
  if p_context is not null and (jsonb_typeof(p_context) <> 'object' or octet_length(p_context::text) > 4000) then
    raise exception using errcode = 'P0001', message = 'feedback: context';
  end if;
  perform pg_advisory_xact_lock(hashtext('reelbook feedback'), hashtext(v_uid::text));
  if (select count(*) from public.feedback f where f.user_id = v_uid and f.created_at > now() - interval '1 hour') >= 3
     or (select count(*) from public.feedback f where f.user_id = v_uid and f.created_at > now() - interval '1 day') >= 10 then
    raise exception using errcode = 'P0001', message = 'feedback: too many',
      hint = 'Thanks, we have your recent messages. You can send more later.';
  end if;
  insert into public.feedback (user_id, body, shot, context) values (v_uid, v_body, p_shot, coalesce(p_context, '{}'))
    returning feedback.id into v_id;
  return v_id;
end $$;

-- Internal: run by the functions above as their owner, never by a client nor by the worker's role directly.
revoke execute on function public.p10_worker_kid() from public, anon, authenticated, service_role;
revoke execute on function public.served(uuid) from public, anon, authenticated, service_role;
revoke execute on function public.p10_used(uuid) from public, anon, authenticated, service_role;
revoke execute on function public.p10_limit(uuid) from public, anon, authenticated, service_role;
revoke execute on function public.p10_slug_ok(text, text[]) from public, anon, authenticated, service_role;
revoke execute on function public.p10_redo_own(uuid, text, text) from public, anon, authenticated, service_role;
revoke execute on function public.p10_note(text, text) from public, anon, authenticated, service_role;
revoke execute on function public.p10_answer(uuid) from public, anon, authenticated, service_role;
revoke execute on function public.p10_ledger(uuid, uuid, uuid, text, text, boolean, jsonb, text) from public, anon, authenticated, service_role;
revoke execute on function public.p10_expire(public.request_claims, jsonb) from public, anon, authenticated, service_role;
revoke execute on function public.p10_sweep() from public, anon, authenticated, service_role;
revoke execute on function public.p10_claim_payload(uuid, boolean) from public, anon, authenticated, service_role;
revoke execute on function public.p10_can_claim(uuid, text, text, numeric) from public, anon, authenticated, service_role;
revoke execute on function public.p10_month_spent() from public, anon, authenticated, service_role;
revoke execute on function public.p10_day_capped(uuid, numeric) from public, anon, authenticated, service_role;
revoke execute on function public.p10_waiting(uuid) from public, anon, authenticated, service_role;
revoke execute on function public.p10_host(text) from public, anon, authenticated, service_role;
revoke execute on function public.p10_holds(uuid, uuid) from public, anon, authenticated, service_role;
revoke execute on function public.p10_lose(uuid, uuid, jsonb) from public, anon, authenticated, service_role;
revoke execute on function public.p10_taken(uuid, uuid, text[], text[], boolean) from public, anon, authenticated, service_role;
revoke execute on function public.p10_page_hash(uuid, text[], text) from public, anon, authenticated, service_role;
revoke execute on function public.p10_pair(uuid, uuid) from public, anon, authenticated, service_role;
revoke execute on function public.p10_slugify(text) from public, anon, authenticated, service_role;
revoke execute on function public.p10_library() from public, anon, authenticated, service_role;
revoke execute on function public.p10_storage_ok(text) from public, anon, authenticated, service_role;
revoke execute on function public.p10_video(jsonb) from public, anon, authenticated, service_role;
revoke execute on function public.p10_source(jsonb, jsonb) from public, anon, authenticated, service_role;
revoke execute on function public.p10_imgs(text) from public, anon, authenticated, service_role;
revoke execute on function public.p10_redo_others(uuid, text, text) from public, anon, authenticated, service_role;
revoke execute on function public.p10_to_computer(uuid) from public, anon, authenticated, service_role;
-- The worker's functions: the worker's role only (granted below, with the role).
revoke execute on function public.worker_claim(uuid, int, text[]) from public, anon, authenticated, service_role;
revoke execute on function public.worker_heartbeat(uuid, uuid, int) from public, anon, authenticated, service_role;
revoke execute on function public.worker_publish_begin(uuid, uuid, text[], bigint) from public, anon, authenticated, service_role;
revoke execute on function public.worker_holds(text) from public, anon, authenticated, service_role;
revoke execute on function public.worker_may_write(text) from public, anon, authenticated, service_role;
revoke execute on function public.worker_publish(uuid, uuid, jsonb, jsonb) from public, anon, authenticated, service_role;
revoke execute on function public.worker_settle(uuid, uuid, text, text, text, int, jsonb) from public, anon, authenticated, service_role;
revoke execute on function public.worker_add_theme(uuid, uuid, jsonb) from public, anon, authenticated, service_role;
-- The app's.
revoke execute on function public.my_processing() from public, anon, service_role;
grant execute on function public.my_processing() to authenticated;
revoke execute on function public.send_feedback(text, text, jsonb) from public, anon, service_role;
grant execute on function public.send_feedback(text, text, jsonb) to authenticated;

-- The worker's role (decision 24): no login of its own; PostgREST and Storage switch to it for a token whose role is
-- reelbook_worker (authenticator is granted it). It is granted anon, so that it gets what the public key already gets
-- (the schemas' usage, the storage tables' rights, which the policies below narrow) and nothing more; its own rights
-- are the worker_* functions and the storage policies below. Made once; a project where the owner may not create roles
-- gets a warning and skips the rest of this block (nothing else depends on it).
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'reelbook_worker') then
    begin
      create role reelbook_worker nologin;
    exception when insufficient_privilege then
      raise warning 'reelbook: the role reelbook_worker could not be created here (no CREATEROLE): the hosted worker cannot sign in on this backend';
      return;
    end;
  end if;
  begin
    if exists (select 1 from pg_roles where rolname = 'authenticator') then execute 'grant reelbook_worker to authenticator'; end if;
    if exists (select 1 from pg_roles where rolname = 'anon') then execute 'grant anon to reelbook_worker'; end if;
  exception when insufficient_privilege then
    raise warning 'reelbook: % (grant reelbook_worker to authenticator, anon to reelbook_worker): run them as the project owner', sqlerrm;
  end;
  execute 'grant execute on function public.worker_claim(uuid, int, text[]) to reelbook_worker';
  execute 'grant execute on function public.worker_heartbeat(uuid, uuid, int) to reelbook_worker';
  execute 'grant execute on function public.worker_publish_begin(uuid, uuid, text[], bigint) to reelbook_worker';
  execute 'grant execute on function public.worker_holds(text) to reelbook_worker';
  execute 'grant execute on function public.worker_may_write(text) to reelbook_worker';
  execute 'grant execute on function public.worker_publish(uuid, uuid, jsonb, jsonb) to reelbook_worker';
  execute 'grant execute on function public.worker_settle(uuid, uuid, text, text, text, int, jsonb) to reelbook_worker';
  execute 'grant execute on function public.worker_add_theme(uuid, uuid, jsonb) to reelbook_worker';
  -- the photos of a live lease: read its folders (worker_holds), write only where an accepted worker_publish_begin of
  -- this attempt allows it (worker_may_write); nothing else of the sheets bucket, and no delete
  execute 'drop policy if exists "worker sheet files read" on storage.objects';
  execute 'drop policy if exists "worker sheet files insert" on storage.objects';
  execute 'drop policy if exists "worker sheet files update" on storage.objects';
  execute $p$create policy "worker sheet files read" on storage.objects for select to reelbook_worker
    using (bucket_id = 'sheets' and public.worker_holds(name))$p$;
  execute $p$create policy "worker sheet files insert" on storage.objects for insert to reelbook_worker
    with check (bucket_id = 'sheets' and public.worker_may_write(name))$p$;
  execute $p$create policy "worker sheet files update" on storage.objects for update to reelbook_worker
    using (bucket_id = 'sheets' and public.worker_may_write(name)) with check (bucket_id = 'sheets' and public.worker_may_write(name))$p$;
end $$;

-- ---------------------------------------------------------------------------
-- P10 slice 2 — the glossary write in one piece (lot S1b; decision 22, P11's debt « two engines run the pass at
-- once »; decision 28 for the server). `rb.py glossary put` checked a sheet's version, then wrote the entries, the
-- reconciliation and the record of the pass in separate requests: two passes that overlap on one sheet, with a
-- republication between them, could leave one word listed for a sheet that no longer holds it (or one missing) on a
-- sheet marked read. Here the whole write is one transaction, under one lock per notebook of an account:
--   glossary_put(theme, doc)  the account's own (authenticated): what `rb.py glossary put` sends once its own checks
--                             passed (the quotes against the sheets' text need the HTML parser: they stay in rb.py);
--   worker_glossary_put       the hosted worker's (reelbook_worker only), after worker_publish of the same attempt, on
--                             the sheets that publish wrote, its cost in the ledger (kind glossary).
-- doc: {"notebook"?, "terms": [entries as the pass writes them], "passed"?: [{"slug", "updated_at"} | "<slug>"],
-- "checked"?: [{"slug", "updated_at"}] (the text each sheet's quotes were checked on), "replace"?: true (glossary_put
-- only: `--replace`)}. Every rule of `rb.py glossary put` (docs/audit-design/
-- P11-glossary.md › Data contract), checked on the sheets locked for share (a publish of one of them waits for this
-- transaction, or this one sees the new version):
--   - a sheet of "passed" whose updated_at is later than the date given is stale: none of the file's items for it is
--     written, it is not reconciled, it is not recorded as read (the next pass reads its new text); an entry whose every
--     item was for stale sheets is skipped; a sheet of "checked" whose updated_at is later than the date given is
--     stale the same way; a photo of a stale sheet is never written; any other photo is a file of its sheet's
--     published version (its html or its card), else bad_doc;
--   - an entry that exists (same term and sense, trimmed, case ignored: glossary_words_one_entry_key) is merged
--     (forms, then sheets by slug), or overwritten with replace (what it holds for a stale sheet, items and photo,
--     stays); a new one is inserted; none is deleted;
--     every quote of a merged or kept item must hold one of the entry's forms;
--   - the fresh sheets of "passed" are reconciled (an entry the file does not give for one of them loses that item) and
--     recorded in glossary_passes with the date given (a row never moves back to an earlier date).
-- Anything wrong: {ok: false, error, problems}, nothing written. Otherwise {ok: true, inserted, updated, unchanged,
-- skipped, removed, stale: [slugs], recorded, kept}.
-- worker_glossary_put is bound to its attempt, not to a live lease: worker_publish ends the lease and closes the request
-- (nothing is settled after a publish). It writes only when that attempt published (its ledger row), less than 30
-- minutes ago, the request is still done, still the account's and still that attempt's claim (else lease_lost), and only
-- on the sheets that publish wrote, by identity, and in their notebooks (processing_ledger.wrote_sheets, wrote_themes,
-- kept by worker_publish, which answers the sheets' versions in `sheets`). Its doc must give in "checked" the version
-- of the text it read for every sheet it names (else bad_doc). A notebook the publish did not write in is refused with
-- no cost kept. One answer per attempt and notebook: its ledger row (kind glossary, glossary_of the attempt, never
-- counted as a video, in the month's spend), replayed as it was (only that row: never another under the same id), the
-- same call sent at once waiting for the first; a late cost is taken once. A pass refused for its file (bad_doc,
-- bad_merge: too large, or wrong) keeps nothing: the worker sends it corrected for the same attempt, and that one is
-- read (Codex 3373 on #161). A pass that misses its window leaves its sheets to read (no glossary_passes row): the
-- computer's nightly pass catches up.
-- Added after P10 slice 2: re-run this whole file to create it (idempotent, additive: nothing else changes).
-- Current accounts: nothing changes; `rb.py glossary put` uses glossary_put once it exists, its old requests before.
-- ---------------------------------------------------------------------------

-- Whitespace collapsed, case ignored: rb.py's _squash, how a quote and a form are compared, whatever the database's
-- collation (Codex 2926, 2938 on #161): Python's whitespace (str.isspace, the no-break spaces of French text included),
-- then the lower case of p10_gl_lower (ICU's, as Python's str.lower(): see glossary_words_one_entry_key).
create or replace function public.p10_gl_squash(x text) returns text
language sql immutable security definer set search_path = '' as $$
  select public.p10_gl_lower(btrim(regexp_replace(coalesce(x, ''),
           '[\s\u001c-\u001f\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+', ' ', 'g')))
$$;

-- The items of `sheets` of an entry, then the new ones: one item per slug, a later one replaces an earlier one in
-- place (rb.py's _glossary_merge and _glossary_row); an item that is not an object is dropped. In one pass, grouped
-- by slug (Codex attention on run.mjs:1386, #161: a word on many sheets no longer rescans the list for each item).
create or replace function public.p10_gl_items(p_old jsonb, p_new jsonb) returns jsonb
language sql immutable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(z.v order by z.o), '[]') from (
    select min(t.o) o, (array_agg(t.x order by t.o desc))[1] v
      from jsonb_array_elements((case when jsonb_typeof(p_old) = 'array' then p_old else '[]' end)
                                || (case when jsonb_typeof(p_new) = 'array' then p_new else '[]' end)) with ordinality t(x, o)
     where jsonb_typeof(t.x) = 'object'
     group by t.x->>'slug') z
$$;

-- The write itself, for the account uid. p_allowed: null (the account's own: any sheet of the notebook), or the only
-- sheets the doc may name, {slug: {"id", …}} (the worker's: the sheets its publish wrote, each by its identity, so a
-- sheet deleted then made again under the same slug is not one of them: Codex 3002 on #161); then "checked" is required
-- for every sheet the doc names (Codex 3023 on #161).
create or replace function public.p10_gl_write(uid uuid, p_theme text, p_doc jsonb, p_allowed jsonb) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  probs text[] := '{}'; v_terms jsonb; v_passed jsonb; v_replace boolean;
  e jsonb; it jsonb; f jsonb; s record; w public.glossary_words; i int := -1; j int;
  v_lbl text; v_term text; v_sense text; v_items jsonb; v_photo jsonb; v_slug text; v_at text; v_t timestamptz; v_k text;
  v_named text[] := '{}'; v_dates jsonb := '{}'; v_given jsonb := '{}'; v_dups jsonb;
  v_stale text[] := '{}'; v_fresh text[] := '{}'; v_by_key jsonb := '{}'; v_rows jsonb[] := '{}';
  v_forms jsonb; v_seen text[]; v_sheets jsonb; v_n int; v_mine text[];
  v_checked jsonb; v_drop text[] := '{}'; v_ph jsonb; v_kept jsonb; v_pics jsonb := '{}'; v_row jsonb; v_q text; v_fsq text[];
  n_ins int := 0; n_upd int := 0; n_same int := 0; n_skip int := 0; n_rm int := 0; n_rec int := 0; n_kept int := 0;
  v_date_re text := '^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(\.\d{1,6})?(Z|[+-]\d\d:?\d\d)$';
  v_shape text := 'passed must be a list of {"slug": "…", "updated_at": "…"} (or of sheet slugs)';
begin
  if uid is null then raise exception using errcode = '42501', message = 'glossary: no account'; end if;
  if not exists (select 1 from public.user_themes t where t.user_id = uid and t.id = p_theme) then
    return jsonb_build_object('ok', false, 'error', 'no_notebook',
      'problems', jsonb_build_array(format('''%s'' is not one of this account''s notebooks', p_theme)));
  end if;
  if jsonb_typeof(p_doc) is distinct from 'object' or jsonb_typeof(p_doc->'terms') is distinct from 'array' then
    return jsonb_build_object('ok', false, 'error', 'bad_doc',
      'problems', jsonb_build_array('expected the output of a glossary pass: {"notebook", "terms": [...]}'));
  end if;
  v_terms := p_doc->'terms'; v_passed := p_doc->'passed'; v_checked := p_doc->'checked';
  v_replace := coalesce(p_doc->'replace' = 'true'::jsonb, false);
  -- 10 000 entries at most (Codex 2979 on #161: a file the old rb.py took, 2 000 entries and more, still goes through)
  if jsonb_array_length(v_terms) > 10000 or octet_length(p_doc::text) > 16000000 then
    return jsonb_build_object('ok', false, 'error', 'bad_doc', 'problems', jsonb_build_array(format(
      'the file is too large: %s entries, %s MB (10 000 entries and 16 MB at most in one put). `rb.py glossary put` '
      'splits it itself, with or without --replace. By hand: each part holds whole groups, an entry with all its items '
      'and its photo, and every sheet that part names (in "passed", an item or a photo) with every entry that names it; '
      'never one entry in two parts (with --replace, the second part would take off the first part''s sheets). The '
      'hosted worker: one pass per attempt and notebook, so send a smaller pass for the same attempt',
      jsonb_array_length(v_terms), round(octet_length(p_doc::text) / 1e6, 1))));
  end if;
  if coalesce(jsonb_typeof(p_doc->'notebook'), 'null') <> 'null' and p_doc->>'notebook' is distinct from p_theme then
    probs := probs || format('the file is the glossary of notebook ''%s'', not of ''%s''', p_doc->>'notebook', p_theme);
  end if;

  -- One writer per notebook of an account at a time (the computer and the server), then the sheets the doc names,
  -- locked for share: their version cannot change before this transaction ends.
  perform pg_advisory_xact_lock(hashtext('reelbook glossary'), hashtext(uid::text || '/' || p_theme));
  select coalesce(array_agg(distinct n.x), '{}') into v_named from (
    select jsonb_array_elements(case when jsonb_typeof(t->'sheets') = 'array' then t->'sheets' else '[]' end)->>'slug' x
      from jsonb_array_elements(v_terms) t where jsonb_typeof(t) = 'object'
    union all select t->'photo'->>'slug' from jsonb_array_elements(v_terms) t
      where jsonb_typeof(t) = 'object' and jsonb_typeof(t->'photo') = 'object'
    union all select case when jsonb_typeof(p) = 'string' then p #>> '{}' else p->>'slug' end
      from jsonb_array_elements(case when jsonb_typeof(v_passed) = 'array' then v_passed else '[]' end) p
      where jsonb_typeof(p) in ('string', 'object')
    union all select p->>'slug' from jsonb_array_elements(case when jsonb_typeof(v_checked) = 'array' then v_checked else '[]' end) p
      where jsonb_typeof(p) = 'object') n where n.x is not null;
  for s in select h.slug, h.updated_at, h.html, h.thumbnail from public.sheets h
      where h.user_id = uid and h.theme = p_theme and h.kind = 'sheet' and h.slug = any (v_named)
        and (p_allowed is null or (p_allowed ? h.slug and h.id::text = p_allowed->h.slug->>'id')) order by h.slug for share loop
    v_dates := v_dates || jsonb_build_object(s.slug, s.updated_at);
    -- the photos of its published version: the files its html shows, and its card (Codex 3197 on #161)
    v_pics := v_pics || jsonb_build_object(s.slug, to_jsonb(public.p10_imgs(s.html)
                || case when s.thumbnail like 'img/%' then array[substr(s.thumbnail, 5)] else '{}'::text[] end));
  end loop;

  -- "passed": the sheets the pass read, each with the updated_at of the text it read (a plain slug: the current one)
  if coalesce(jsonb_typeof(v_passed), 'null') <> 'null' then
    if jsonb_typeof(v_passed) <> 'array' then
      probs := probs || v_shape;
    else
      j := -1;
      for it in select x from jsonb_array_elements(v_passed) x loop
        j := j + 1;
        v_slug := case when jsonb_typeof(it) = 'string' then it #>> '{}'
                       when jsonb_typeof(it) = 'object' and jsonb_typeof(it->'slug') = 'string' then it->>'slug' end;
        if coalesce(v_slug, '') = '' then probs := probs || v_shape; continue; end if;
        if not v_dates ? v_slug then
          probs := probs || format('passed[%s]: ''%s'' is not a sheet of this notebook%s', j, v_slug,
                                   case when p_allowed is not null then ' that this publish wrote' else '' end);
          continue;
        end if;
        if jsonb_typeof(it) = 'string' then
          v_at := v_dates->>v_slug;
        else
          v_at := it->>'updated_at';
          v_t := null;
          if jsonb_typeof(it->'updated_at') = 'string' and v_at ~ v_date_re then
            begin v_t := v_at::timestamptz; exception when others then v_t := null; end;
          end if;
          if v_t is null then
            probs := probs || format('passed[%s]: ''%s'': updated_at %s is not a full date-time with its time zone', j, v_slug,
                                     coalesce(it->'updated_at', 'null'::jsonb));
            continue;
          end if;
          if v_t > (v_dates->>v_slug)::timestamptz then
            probs := probs || format('passed[%s]: ''%s'': updated_at %s is later than the sheet''s (%s)', j, v_slug, v_at, v_dates->>v_slug);
            continue;
          end if;
        end if;
        if not v_given ? v_slug or v_at::timestamptz < (v_given->>v_slug)::timestamptz then
          v_given := v_given || jsonb_build_object(v_slug, v_at);   -- a sheet listed twice: its earliest date
        end if;
      end loop;
      for v_slug, v_at in select x.key, x.value #>> '{}' from jsonb_each(v_given) x loop
        if v_at::timestamptz < (v_dates->>v_slug)::timestamptz then v_stale := v_stale || v_slug; else v_fresh := v_fresh || v_slug; end if;
      end loop;
    end if;
  end if;

  -- "checked": the version of each sheet whose text the quotes were checked against (rb.py sends it, with or without
  -- "passed": Codex 1644 on #161). A sheet published again since gets none of the file's items, as a stale sheet of
  -- "passed", and is neither reconciled nor recorded.
  v_drop := v_stale; v_seen := '{}';
  if coalesce(jsonb_typeof(v_checked), 'null') <> 'null' then
    if jsonb_typeof(v_checked) <> 'array' then
      probs := probs || 'checked must be a list of {"slug": "…", "updated_at": "…"}'::text;
    else
      j := -1;
      for it in select x from jsonb_array_elements(v_checked) x loop
        j := j + 1;
        v_slug := case when jsonb_typeof(it) = 'object' and jsonb_typeof(it->'slug') = 'string' then it->>'slug' end;
        v_at := case when jsonb_typeof(it) = 'object' and jsonb_typeof(it->'updated_at') = 'string' then it->>'updated_at' end;
        v_t := null;
        if v_at ~ v_date_re then
          begin v_t := v_at::timestamptz; exception when others then v_t := null; end;
        end if;
        if coalesce(v_slug, '') = '' or v_t is null then
          probs := probs || format('checked[%s]: expected {"slug": "…", "updated_at": "<a full date-time with its time zone>"}', j);
        elsif not v_dates ? v_slug then
          probs := probs || format('checked[%s]: ''%s'' is not a sheet of this notebook%s', j, v_slug,
                                   case when p_allowed is not null then ' that this publish wrote' else '' end);
        elsif v_t > (v_dates->>v_slug)::timestamptz then
          probs := probs || format('checked[%s]: ''%s'': updated_at %s is later than the sheet''s (%s)', j, v_slug, v_at, v_dates->>v_slug);
        else
          v_seen := v_seen || v_slug;
          if v_t < (v_dates->>v_slug)::timestamptz and not v_slug = any (v_drop) then v_drop := v_drop || v_slug; end if;
        end if;
      end loop;
    end if;
  end if;
  -- the worker's: the version of the text it read, for every sheet it names, one where it found no word included
  -- (Codex 3023 on #161: without it, a sheet published again since the worker read it would be taken as read)
  if p_allowed is not null then
    for v_slug in select x from unnest(v_named) x where v_dates ? x and not x = any (v_seen) order by 1 loop
      probs := probs || format('checked: ''%s'' is missing: give the updated_at of the text the pass read for every sheet the file names (worker_publish answers it in sheets)', v_slug);
    end loop;
  end if;
  v_fresh := array(select x from unnest(v_fresh) x where not x = any (v_drop));

  -- an entry with the same term and sense as an earlier one: {its index: the earlier one's}, found in one query (a
  -- file of 10 000 entries stays linear: Codex 2979 on #161)
  select coalesce(jsonb_object_agg(z.i::text, z.f), '{}') into v_dups from (
    select y.o - 1 i, first_value(y.o - 1) over (partition by y.k order by y.o) f from (
      select o, public.p10_gl_key(t->>'term') || E'\x1f'
                || public.p10_gl_key(case when jsonb_typeof(t->'sense') = 'string' then t->>'sense' end) k
        from jsonb_array_elements(v_terms) with ordinality x(t, o)
        where jsonb_typeof(t) = 'object' and jsonb_typeof(t->'term') = 'string' and public.p10_gl_clean(t->>'term') is not null
          and coalesce(jsonb_typeof(t->'sense'), 'null') in ('null', 'string')) y) z
    where z.i <> z.f;

  -- the entries, checked then made as rb.py's _glossary_row makes them
  for e in select x from jsonb_array_elements(v_terms) x loop
    i := i + 1;
    if jsonb_typeof(e) is distinct from 'object' then probs := probs || format('terms[%s]: not an object', i); continue; end if;
    v_term := case when jsonb_typeof(e->'term') = 'string' then public.p10_gl_clean(e->>'term') end;
    v_lbl := format('terms[%s]', i) || case when v_term is not null then format(' « %s »', v_term) else '' end;
    if v_term is null then probs := probs || (v_lbl || ': term is missing'); end if;
    if jsonb_typeof(e->'definition') is distinct from 'string' or public.p10_gl_clean(e->>'definition') is null then
      probs := probs || (v_lbl || ': definition is missing');
    end if;
    if jsonb_typeof(e->'forms') is distinct from 'array' or jsonb_array_length(e->'forms') = 0 or exists (
         select 1 from jsonb_array_elements(e->'forms') x where jsonb_typeof(x) <> 'string' or public.p10_gl_clean(x #>> '{}') is null) then
      probs := probs || (v_lbl || ': forms must be a list of at least one string');
    end if;
    if jsonb_typeof(e->'confidence') is distinct from 'string' or e->>'confidence' not in ('sure', 'unsure') then
      probs := probs || (v_lbl || ': confidence must be one of sure, unsure');
    end if;
    for v_k in select unnest(array['sense', 'kind', 'doubt', 'spelling']) loop
      if coalesce(jsonb_typeof(e->v_k), 'null') not in ('null', 'string') then
        probs := probs || (v_lbl || ': ' || v_k || ' must be a string or null');
      end if;
    end loop;
    if public.p10_gl_clean(case when jsonb_typeof(e->'doubt') = 'string' then e->>'doubt' end) is not null
       and e->>'confidence' is distinct from 'unsure' then
      probs := probs || (v_lbl || ': doubt goes only with confidence « unsure »');
    end if;
    if coalesce(jsonb_typeof(e->'related'), 'null') <> 'null' and (jsonb_typeof(e->'related') <> 'array'
       or exists (select 1 from jsonb_array_elements(e->'related') x where jsonb_typeof(x) <> 'string')) then
      probs := probs || (v_lbl || ': related must be a list of strings');
    end if;
    v_sense := case when jsonb_typeof(e->'sense') = 'string' then public.p10_gl_clean(e->>'sense') end;
    v_k := null;
    if v_term is not null and coalesce(jsonb_typeof(e->'sense'), 'null') in ('null', 'string') then
      v_k := public.p10_gl_key(v_term) || E'\x1f' || public.p10_gl_key(v_sense);
      if v_dups ? i::text then
        probs := probs || (v_lbl || format(': same term and sense as terms[%s]', v_dups->>i::text));
        v_k := null;
      end if;
    end if;
    v_items := '[]';
    if coalesce(jsonb_typeof(e->'sheets'), 'null') not in ('null', 'array') then
      probs := probs || (v_lbl || ': sheets must be a list');
    else
      j := -1;
      -- the entry's forms, made comparable once (not once per item)
      v_fsq := array(select k from (select public.p10_gl_squash(x #>> '{}') k from jsonb_array_elements(
                 case when jsonb_typeof(e->'forms') = 'array' then e->'forms' else '[]' end) x where jsonb_typeof(x) = 'string') y where k <> '');
      for it in select x from jsonb_array_elements(case when jsonb_typeof(e->'sheets') = 'array' then e->'sheets' else '[]' end) x loop
        j := j + 1;
        if jsonb_typeof(it) is distinct from 'object' then probs := probs || (v_lbl || format(': sheets[%s]: not an object', j)); continue; end if;
        if jsonb_typeof(it->'where') is distinct from 'string' or it->>'where' not in ('text', 'title', 'caption', 'chip') then
          probs := probs || (v_lbl || format(': sheets[%s]: where must be one of text, title, caption, chip', j));
        end if;
        v_q := case when jsonb_typeof(it->'quote') = 'string' then public.p10_gl_squash(it->>'quote') end;
        if coalesce(v_q, '') = '' then
          probs := probs || (v_lbl || format(': sheets[%s]: quote is missing', j));
        elsif jsonb_typeof(e->'forms') = 'array' and not exists (select 1 from unnest(v_fsq) k where position(k in v_q) > 0) then
          probs := probs || (v_lbl || format(': sheets[%s]: the quote holds none of the entry''s forms', j));
        end if;
        if jsonb_typeof(it->'slug') is distinct from 'string' or not v_dates ? (it->>'slug') then
          probs := probs || (v_lbl || format(': sheets[%s]: ''%s'' is not a sheet of this notebook%s', j, it->>'slug',
                                             case when p_allowed is not null then ' that this publish wrote' else '' end));
          continue;
        end if;
        v_items := v_items || jsonb_build_array(jsonb_build_object('slug', it->'slug', 'quote', it->'quote', 'where', it->'where'));
      end loop;
    end if;
    v_photo := null;
    if coalesce(jsonb_typeof(e->'photo'), 'null') <> 'null' then
      if jsonb_typeof(e->'photo') <> 'object' or jsonb_typeof(e->'photo'->'file') is distinct from 'string'
         or public.p10_gl_clean(e->'photo'->>'file') is null then
        probs := probs || (v_lbl || ': photo must be null or {slug, file}');
      elsif jsonb_typeof(e->'photo'->'slug') is distinct from 'string' or not v_dates ? (e->'photo'->>'slug') then
        probs := probs || (v_lbl || format(': photo: ''%s'' is not a sheet of this notebook', e->'photo'->>'slug'));
      else
        v_photo := jsonb_build_object('slug', e->'photo'->>'slug',
                                      'file', regexp_replace(public.p10_gl_clean(e->'photo'->>'file'), '^img/', ''));
        -- a file of the sheet's published version only (Codex 3197 on #161): an old photo left in its folder after a
        -- republication is not one; a photo of a sheet published again since the pass read it is never written
        if not (v_photo->>'slug' = any (v_drop)) and not coalesce(v_pics->(v_photo->>'slug') ? (v_photo->>'file'), false) then
          probs := probs || (v_lbl || format(': photo: ''%s'' is not a photo of the published version of sheet ''%s'' (its html or its card)',
                                             v_photo->>'file', v_photo->>'slug'));
          v_photo := null;
        end if;
      end if;
    end if;
    if cardinality(probs) > 0 then continue; end if;
    v_items := public.p10_gl_items('[]', v_items);
    -- built apart, then put in place: array_append over a whole expression copied the array at each entry (Codex
    -- attention on run.mjs:1386, #161: 6 of the 11 s of 10 000 entries)
    v_row := jsonb_build_object(
      'key', v_k, 'mine', (select coalesce(jsonb_agg(x->'slug'), '[]') from jsonb_array_elements(v_items) x),
      'term', v_term, 'sense', v_sense,
      'forms', (select jsonb_agg(to_jsonb(public.p10_gl_clean(x #>> '{}')) order by o) from jsonb_array_elements(e->'forms') with ordinality t(x, o)),
      'kind', public.p10_gl_clean(case when jsonb_typeof(e->'kind') = 'string' then e->>'kind' end),
      'definition', public.p10_gl_clean(e->>'definition'), 'confidence', e->>'confidence',
      'doubt', public.p10_gl_clean(case when jsonb_typeof(e->'doubt') = 'string' then e->>'doubt' end),
      'spelling', public.p10_gl_clean(case when jsonb_typeof(e->'spelling') = 'string' then e->>'spelling' end),
      -- a photo of a sheet published again since: never written (Codex 3120 on #161)
      'photo', v_photo, 'photo_stale', coalesce(v_photo->>'slug' = any (v_drop), false),
      'related', coalesce(case when jsonb_typeof(e->'related') = 'array' then e->'related' end, '[]'),
      'all', jsonb_array_length(v_items),
      'sheets', (select coalesce(jsonb_agg(x order by o), '[]') from jsonb_array_elements(v_items) with ordinality t(x, o)
                 where not (x->>'slug' = any (v_drop))));
    v_rows[cardinality(v_rows) + 1] := v_row;
  end loop;
  if cardinality(probs) > 0 then
    return jsonb_build_object('ok', false, 'error', 'bad_doc', 'problems', to_jsonb(probs));
  end if;

  v_by_key := (select coalesce(jsonb_object_agg(r->>'key', r->'mine'), '{}') from unnest(v_rows) r);
  begin
    foreach e in array v_rows loop
      -- an entry whose every item was for a sheet published again since the pass read it: nothing of it is written
      if (e->>'all')::int > 0 and jsonb_array_length(e->'sheets') = 0 then n_skip := n_skip + 1; continue; end if;
      select * into w from public.glossary_words g where g.user_id = uid and g.theme = p_theme
        and public.p10_gl_key(g.term) = public.p10_gl_key(e->>'term') and public.p10_gl_key(g.sense) = public.p10_gl_key(e->>'sense')
        for update;   -- the key of glossary_words_one_entry_key, rb.py's (Codex 3228 on #161)
      if not found then
        insert into public.glossary_words (user_id, theme, term, sense, forms, kind, definition, confidence, doubt, spelling,
                                           photo, related, sheets)
          values (uid, p_theme, e->>'term', e->>'sense', e->'forms', e->>'kind', e->>'definition', e->>'confidence', e->>'doubt',
                  e->>'spelling', case when (e->>'photo_stale')::boolean then null else nullif(e->'photo', 'null'::jsonb) end,
                  e->'related', e->'sheets');
        n_ins := n_ins + 1;
      elsif v_replace then
        -- overwritten, but what is stored for a sheet published again since the pass read it stays (Codex 3149, 3120 on
        -- #161): its items (checked against the new forms), and its photo
        v_kept := (select coalesce(jsonb_agg(x order by o), '[]') from jsonb_array_elements(
                     case when jsonb_typeof(w.sheets) = 'array' then w.sheets else '[]' end) with ordinality t(x, o)
                   where jsonb_typeof(x) = 'object' and x->>'slug' = any (v_drop));
        v_sheets := (e->'sheets') || v_kept;
        -- the stored photo of a sheet published again since is kept, whatever photo the file gives (Codex 3201 on
        -- #161); a photo the file gives from such a sheet is never written
        v_ph := case when coalesce(w.photo->>'slug' = any (v_drop), false) or (e->>'photo_stale')::boolean
                     then w.photo else nullif(e->'photo', 'null'::jsonb) end;
        for it in select x from jsonb_array_elements(v_kept) x loop
          if jsonb_typeof(it->'quote') is distinct from 'string' or not exists (select 1 from jsonb_array_elements(e->'forms') k
               where position(public.p10_gl_squash(k #>> '{}') in public.p10_gl_squash(it->>'quote')) > 0) then
            probs := probs || format('« %s »: the quote already stored for sheet ''%s'' (published again since the pass read it, so kept) holds none of the entry''s forms (%s)',
              e->>'term', it->>'slug', (select string_agg(x #>> '{}', ', ') from jsonb_array_elements(e->'forms') x));
          end if;
        end loop;
        if (w.term, w.sense, w.forms, w.kind, w.definition, w.confidence, w.doubt, w.spelling, w.photo, w.related, w.sheets)
           is not distinct from (e->>'term', e->>'sense', e->'forms', e->>'kind', e->>'definition', e->>'confidence', e->>'doubt',
                                 e->>'spelling', v_ph, e->'related', v_sheets) then
          n_same := n_same + 1;
        else
          update public.glossary_words g set term = e->>'term', sense = e->>'sense', forms = e->'forms', kind = e->>'kind',
              definition = e->>'definition', confidence = e->>'confidence', doubt = e->>'doubt', spelling = e->>'spelling',
              photo = v_ph, related = e->'related', sheets = v_sheets
            where g.id = w.id;
          n_upd := n_upd + 1;
        end if;
      else
        -- the stored forms, then the file's it did not have (case and spaces ignored); the stored items, then the file's
        v_forms := '[]'; v_seen := '{}';
        for f in select x from jsonb_array_elements((case when jsonb_typeof(w.forms) = 'array' then w.forms else '[]' end) || (e->'forms')) x loop
          v_k := case when jsonb_typeof(f) = 'string' then public.p10_gl_squash(f #>> '{}') else '' end;
          if v_k <> '' and not v_k = any (v_seen) then v_seen := v_seen || v_k; v_forms := v_forms || jsonb_build_array(f); end if;
        end loop;
        v_sheets := public.p10_gl_items(w.sheets, e->'sheets');
        for it in select x from jsonb_array_elements(v_sheets) x loop
          if jsonb_typeof(it->'quote') is distinct from 'string' or not exists (select 1 from unnest(v_seen) k
               where position(k in public.p10_gl_squash(it->>'quote')) > 0) then
            probs := probs || format('« %s »: the quote %s sheet ''%s'' holds none of the forms of the merged entry (%s)', e->>'term',
              case when exists (select 1 from jsonb_array_elements(e->'sheets') y where y->>'slug' is not distinct from it->>'slug')
                   then 'of' else 'already stored for' end, it->>'slug',
              (select string_agg(x #>> '{}', ', ') from jsonb_array_elements(v_forms) x));
          end if;
        end loop;
        if v_forms = w.forms and v_sheets = w.sheets then
          n_same := n_same + 1;
        else
          update public.glossary_words g set forms = v_forms, sheets = v_sheets where g.id = w.id;
          n_upd := n_upd + 1;
        end if;
      end if;
    end loop;
    if cardinality(probs) > 0 then
      raise exception using errcode = 'RBGL1', message = 'glossary: a merge would store a quote without a form';
    end if;

    -- the fresh sheets of "passed" are reconciled: an entry the file does not give for one of them loses that item
    if cardinality(v_fresh) > 0 then
      for w in select * from public.glossary_words g where g.user_id = uid and g.theme = p_theme and jsonb_typeof(g.sheets) = 'array'
          and exists (select 1 from jsonb_array_elements(g.sheets) x where jsonb_typeof(x) = 'object' and x->>'slug' = any (v_fresh))
          order by g.id for update loop
        v_mine := array(select jsonb_array_elements_text(coalesce(v_by_key->(public.p10_gl_key(w.term) || E'\x1f' || public.p10_gl_key(w.sense)), '[]')));
        v_sheets := (select coalesce(jsonb_agg(x order by o), '[]') from jsonb_array_elements(w.sheets) with ordinality t(x, o)
                     where not (jsonb_typeof(x) = 'object' and x->>'slug' = any (v_fresh) and not (x->>'slug' = any (v_mine))));
        v_n := jsonb_array_length(w.sheets) - jsonb_array_length(v_sheets);
        if v_n > 0 then
          update public.glossary_words g set sheets = v_sheets where g.id = w.id;
          n_rm := n_rm + v_n;
        end if;
      end loop;
      -- and recorded as read, with the date given; a row never moves back to an earlier date
      for v_slug in select unnest(v_fresh) order by 1 loop
        insert into public.glossary_passes as p (user_id, theme, slug, sheet_updated_at, passed_at)
          values (uid, p_theme, v_slug, (v_given->>v_slug)::timestamptz, now())
          on conflict (user_id, theme, slug) do update set sheet_updated_at = excluded.sheet_updated_at, passed_at = excluded.passed_at
          where p.sheet_updated_at <= excluded.sheet_updated_at;
        get diagnostics v_n = row_count;
        if v_n = 1 then n_rec := n_rec + 1; else n_kept := n_kept + 1; end if;
      end loop;
    end if;
  exception
    when sqlstate 'RBGL1' then
      return jsonb_build_object('ok', false, 'error', 'bad_merge', 'problems', to_jsonb(probs));
    when unique_violation then   -- an older rb.py inserting the same word without this function: nothing written, call again
      return jsonb_build_object('ok', false, 'error', 'busy',
        'problems', jsonb_build_array('another command wrote the same word meanwhile: call again'));
  end;
  return jsonb_build_object('ok', true, 'inserted', n_ins, 'updated', n_upd, 'unchanged', n_same, 'skipped', n_skip,
    'removed', n_rm, 'stale', to_jsonb(array(select x from unnest(v_drop) x order by 1)), 'recorded', n_rec, 'kept', n_kept);
end $$;

-- The account's own write (`rb.py glossary put`, signed in).
create or replace function public.glossary_put(p_theme text, p_doc jsonb) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
begin
  if auth.uid() is null then raise exception using errcode = '42501', message = 'glossary: sign in first'; end if;
  return public.p10_gl_write(auth.uid(), p_theme, p_doc, null);
end $$;

-- The hosted worker's write, after worker_publish of the same attempt (see the head of this section).
create or replace function public.worker_glossary_put(p_request uuid, p_attempt uuid, p_theme text, p_doc jsonb,
  p_cost jsonb default '{}') returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare r public.requests; c public.request_claims; l public.processing_ledger; x public.processing_ledger; v jsonb; g uuid;
  v_cost jsonb := (case when jsonb_typeof(p_cost) = 'object' then p_cost else '{}'::jsonb end) || '{"kind": "glossary"}'::jsonb;
begin
  perform public.p10_worker_kid();
  if p_attempt is null or p_request is null then raise exception using errcode = '22023', message = 'worker: request and attempt required'; end if;
  -- a video attempt of this request: a glossary row of the ledger is not one (p10_pair, Codex 3235 on #161)
  if not public.p10_pair(p_request, p_attempt) then return jsonb_build_object('ok', false, 'error', 'bad_attempt'); end if;
  select * into r from public.requests q where q.id = p_request for share;
  select * into c from public.request_claims k where k.request_id = p_request for share;
  if c.request_id is null then return jsonb_build_object('ok', false, 'error', 'bad_attempt'); end if;
  -- the attempt's own row (worker_publish writes it holding the claim's row: it is settled here)
  select * into l from public.processing_ledger y where y.attempt = p_attempt and y.glossary_of is null;
  -- a notebook its publish did not write in: refused, and no cost kept, whatever the name (Codex 3264, 3338 on #161)
  if l.wrote_themes is not null and (p_theme is null or not (p_theme = any (l.wrote_themes))) then
    return jsonb_build_object('ok', false, 'error', 'bad_doc',
      'problems', jsonb_build_array(format('''%s'' is not a notebook this publish wrote in', p_theme)));
  end if;
  -- the pass's own row of the ledger: one per attempt and notebook its publish wrote in (Codex 3236 on #161); an
  -- attempt whose notebooks are not known (nothing published, or published before this schema) gets one row whatever
  -- the notebook named: a cost is kept once per (attempt, notebook accepted) (Codex 3338 on #161)
  g := md5('reelbook glossary ' || p_attempt::text || '/' || case when l.wrote_themes is not null then p_theme else '' end)::uuid;
  -- one call per key at a time (Codex 3242 on #161): the same call sent again waits here, then reads the first one's
  -- answer below; the pass is never run twice
  perform pg_advisory_xact_lock(hashtext('reelbook glossary attempt'), hashtext(g::text));
  select * into x from public.processing_ledger y where y.attempt = g;
  if x.attempt is not null then
    -- only this pass's own row is replayed: a glossary row of this attempt and request; any other row under that id
    -- (a video's attempt) is never read back nor charged (Codex 3310 on #161)
    if x.kind is distinct from 'glossary' or x.glossary_of is distinct from p_attempt or x.request_id is distinct from p_request then
      return jsonb_build_object('ok', false, 'error', 'bad_attempt');
    end if;
    perform public.p10_ledger(g, null, p_request, 'lost', null, false, v_cost, null);   -- a late cost, once
    return public.p10_answer(g);
  end if;
  -- the lease is live, the request still this claim's and nothing published yet: nothing written, nothing kept (the
  -- worker publishes first). A request deleted or taken back meanwhile is not this case (Codex 3248 on #161).
  if l.attempt is null and c.attempt = p_attempt and c.lease_until > clock_timestamp() and r.id is not null
     and r.user_id = c.user_id and r.status = 'processing' and r.processed_at is not distinct from c.claimed_at then
    return jsonb_build_object('ok', false, 'error', 'not_published');
  end if;
  if l.outcome is distinct from 'published' or l.wrote_sheets is null or c.attempt is distinct from p_attempt or r.id is null
     or r.user_id is distinct from c.user_id or l.user_id is distinct from c.user_id or r.status is distinct from 'done'
     or l.at < clock_timestamp() - interval '30 minutes' then
    v := jsonb_build_object('ok', false, 'error', 'lease_lost');
  else
    -- the sheets this publish wrote, by identity (worker_publish kept them: Codex 3259, 3002 on #161), never a sheet
    -- of its session from another video, one added since, nor one made again under the same slug
    v := public.p10_gl_write(c.user_id, p_theme, case when jsonb_typeof(p_doc) = 'object' then p_doc - 'replace' else p_doc end, l.wrote_sheets);
    -- nothing written, nothing kept: call again (busy), or send a corrected pass for the same attempt (a file refused,
    -- too large or wrong, bad_doc or bad_merge: Codex 3373 on #161); the key stays free until a pass is taken, so the
    -- cost is kept once, with the pass accepted
    if v->>'error' in ('busy', 'bad_doc', 'bad_merge') then return v; end if;
  end if;
  perform public.p10_ledger(g, c.user_id, p_request,
    case when (v->>'ok')::boolean then 'published' when v->>'error' = 'lease_lost' then 'lost' else 'failed' end,
    v->>'error', false, v_cost, null);
  update public.processing_ledger y set answer = v, glossary_of = p_attempt where y.attempt = g;
  return v;
end $$;

-- Internal: run by the functions above as their owner only.
revoke execute on function public.p10_gl_squash(text) from public, anon, authenticated, service_role;
revoke execute on function public.p10_gl_items(jsonb, jsonb) from public, anon, authenticated, service_role;
revoke execute on function public.p10_gl_write(uuid, text, jsonb, jsonb) from public, anon, authenticated, service_role;
-- The account's: authenticated only.
revoke execute on function public.glossary_put(text, jsonb) from public, anon, service_role;
grant execute on function public.glossary_put(text, jsonb) to authenticated;
-- The worker's: its role only, when the role exists (made in the section above).
revoke execute on function public.worker_glossary_put(uuid, uuid, text, jsonb, jsonb) from public, anon, authenticated, service_role;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'reelbook_worker') then
    execute 'grant execute on function public.worker_glossary_put(uuid, uuid, text, jsonb, jsonb) to reelbook_worker';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- P10 slice 2 — the glossary pass of the server, read and cost (lot S1d; decision 28, the gaps of lot S3 on #164).
-- Two functions of the hosted worker (reelbook_worker only), with the guards of worker_glossary_put: the key (kid), the
-- request and its video attempt (p10_pair), that attempt's publish less than 30 minutes ago with the request still done,
-- still the account's and still that attempt's claim (else lease_lost; not_published while its lease runs and nothing
-- is published), and a notebook that publish wrote in (processing_ledger.wrote_themes; else bad_theme, nothing kept:
-- worker_glossary_put answers bad_doc for the same case).
--   worker_glossary_get(request, attempt, notebook)  the notebook's glossary now, as `rb.py glossary sheets --pending`
--     gives it to the pass in "glossary" (skill/reelbook/glossary.md): its entries as {term, sense, forms, definition}
--     (rb.py's GLOSSARY_SHORT, as stored), by how many sheets use them, then term, then sense (rb.py's _glossary_key:
--     trimmed, lower case of p10_gl_key, compared as Python compares strings: code points, collation "C"). Only that
--     notebook of that account, nothing else: {ok: true, notebook, glossary, entries, bytes}. A notebook the publish did
--     not name is refused even when the publish's notebooks are not known: a publish before S1b (wrote_sheets and
--     wrote_themes null), done and within the window, answers bad_theme for every notebook (lease_lost past the window).
--     Bounded: more than 2 000 entries or 200 000 bytes of JSON answers {ok: false, error: 'too_large', entries, bytes}
--     and no entry (the pass would run on part of the glossary and create again the words it was not shown: the worker
--     leaves the notebook to the computer, whose pass reads the whole glossary). The bytes are measured before the list
--     is built (a lower bound, entry by entry: then bytes is that bound); only under it is the list built and measured.
--     Reads only: no lock, no row kept.
--   worker_glossary_cost(request, attempt, notebook, cost)  the cost of a pass of that notebook that wrote nothing (its
--     answer refused by the worker's own checks, cut by its token limit, or a file the database refused that the worker
--     does not send again): kept in the ledger once per (attempt, notebook), on the row worker_glossary_put would have
--     taken (same key, same lock, kind glossary, glossary_of the attempt, outcome failed, never counted as a video, in
--     the month's spend). cost: {usd (required, else bad_cost and nothing kept), calls?, seconds?, prompt?, reason?
--     ([a-z_], 32 at most; else not_sent)}. Answer {ok: true, kept, outcome}; the same call again: {ok: true, kept:
--     false, replay: true, outcome}. Past the window (lease_lost) the cost is kept all the same (outcome lost), as
--     worker_glossary_put keeps a late pass's: every dollar a pass spent is in the ledger once.
-- One answer per (attempt, notebook): the first function to take the key closes it. A worker_glossary_put that comes
-- after a cost for the same key writes nothing and replays {ok: false, error: 'closed', reason}; its own cost is not
-- taken (the row's cost is reported: p10_ledger takes a late cost only once). A cost that comes after a put replays that
-- put's row; it adds its cost only when that put sent none (p10_ledger's late cost, once). So a key never counts two
-- costs, and a pass whose cost is kept is never written afterwards (the model is asked once per notebook: lot S3).
-- Added after P10 slice 2: re-run this whole file to create them (idempotent, additive: nothing else changes).
-- Current accounts: nothing changes; the worker of lot S3 calls them once they exist.
-- ---------------------------------------------------------------------------

-- The glossary of a notebook a publish of the hosted worker wrote in, for its glossary pass (see the head of this section).
create or replace function public.worker_glossary_get(p_request uuid, p_attempt uuid, p_theme text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare r public.requests; c public.request_claims; l public.processing_ledger; v_n int; v jsonb; v_bytes int; v_low bigint;
begin
  perform public.p10_worker_kid();
  if p_attempt is null or p_request is null then raise exception using errcode = '22023', message = 'worker: request and attempt required'; end if;
  -- a video attempt of this request: a glossary row of the ledger is not one (p10_pair)
  if not public.p10_pair(p_request, p_attempt) then return jsonb_build_object('ok', false, 'error', 'bad_attempt'); end if;
  select * into r from public.requests q where q.id = p_request;
  select * into c from public.request_claims k where k.request_id = p_request;
  if c.request_id is null then return jsonb_build_object('ok', false, 'error', 'bad_attempt'); end if;
  select * into l from public.processing_ledger y where y.attempt = p_attempt and y.glossary_of is null;
  -- the lease is live, the request still this claim's and nothing published yet (as worker_glossary_put)
  if l.attempt is null and c.attempt = p_attempt and c.lease_until > clock_timestamp() and r.id is not null
     and r.user_id = c.user_id and r.status = 'processing' and r.processed_at is not distinct from c.claimed_at then
    return jsonb_build_object('ok', false, 'error', 'not_published');
  end if;
  if l.outcome is distinct from 'published' or c.attempt is distinct from p_attempt or r.id is null
     or r.user_id is distinct from c.user_id or l.user_id is distinct from c.user_id or r.status is distinct from 'done'
     or l.at < clock_timestamp() - interval '30 minutes' then
    return jsonb_build_object('ok', false, 'error', 'lease_lost');
  end if;
  -- only a notebook this publish wrote in, named by it: never another notebook of the account. A publish before S1b
  -- (wrote_sheets and wrote_themes null) named none: bad_theme, the answer lot S3 codes against (Codex 3618 on #166)
  if l.wrote_sheets is null or l.wrote_themes is null or p_theme is null or not (p_theme = any (l.wrote_themes)) then
    return jsonb_build_object('ok', false, 'error', 'bad_theme');
  end if;
  select count(*)::int into v_n from public.glossary_words g where g.user_id = c.user_id and g.theme = p_theme;
  if v_n > 2000 then
    return jsonb_build_object('ok', false, 'error', 'too_large', 'entries', v_n, 'bytes', null);
  end if;
  -- the size measured before the list is built (Codex 3631 on #166): the bytes of term, sense and definition as stored
  -- (their length, without reading them) and of forms as rendered, entry by entry: a lower bound of the list's JSON
  -- (keys, quotes and escapes only add). Above the bound: too_large, the list never built (1 500 definitions of 1 MiB
  -- would make a value past jsonb's limit, an error instead of this answer)
  select coalesce(sum(octet_length(g.term)::bigint + coalesce(octet_length(g.sense), 0) + octet_length(g.definition)
                      + coalesce(octet_length(g.forms::text), 0)), 0)
    into v_low from public.glossary_words g where g.user_id = c.user_id and g.theme = p_theme;
  if v_low > 200000 then
    return jsonb_build_object('ok', false, 'error', 'too_large', 'entries', v_n, 'bytes', v_low);
  end if;
  select coalesce(jsonb_agg(jsonb_build_object('term', g.term, 'sense', g.sense, 'forms', g.forms, 'definition', g.definition)
           order by case when jsonb_typeof(g.sheets) = 'array' then jsonb_array_length(g.sheets) else 0 end desc,
                    public.p10_gl_key(g.term) collate pg_catalog."C", public.p10_gl_key(g.sense) collate pg_catalog."C", g.id), '[]')
    into v from public.glossary_words g where g.user_id = c.user_id and g.theme = p_theme;
  v_bytes := octet_length(v::text);
  if v_bytes > 200000 then
    return jsonb_build_object('ok', false, 'error', 'too_large', 'entries', v_n, 'bytes', v_bytes);
  end if;
  return jsonb_build_object('ok', true, 'notebook', p_theme, 'glossary', v, 'entries', v_n, 'bytes', v_bytes);
end $$;

-- The cost of a glossary pass that wrote nothing, kept once per (attempt, notebook) (see the head of this section).
create or replace function public.worker_glossary_cost(p_request uuid, p_attempt uuid, p_theme text, p_cost jsonb)
  returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare r public.requests; c public.request_claims; l public.processing_ledger; x public.processing_ledger; g uuid;
  v_cost jsonb := (case when jsonb_typeof(p_cost) = 'object' then p_cost else '{}'::jsonb end) || '{"kind": "glossary"}'::jsonb;
  v_reason text; v_out text; v_ans jsonb;
begin
  perform public.p10_worker_kid();
  if p_attempt is null or p_request is null then raise exception using errcode = '22023', message = 'worker: request and attempt required'; end if;
  if not public.p10_pair(p_request, p_attempt) then return jsonb_build_object('ok', false, 'error', 'bad_attempt'); end if;
  -- a cost is a number of dollars: without one nothing is kept, and the key stays free
  if not coalesce(v_cost->>'usd' ~ '^[0-9]+(\.[0-9]+)?$', false) then return jsonb_build_object('ok', false, 'error', 'bad_cost'); end if;
  v_reason := case when v_cost->>'reason' ~ '^[a-z_]{1,32}$' then v_cost->>'reason' else 'not_sent' end;
  select * into r from public.requests q where q.id = p_request for share;
  select * into c from public.request_claims k where k.request_id = p_request for share;
  if c.request_id is null then return jsonb_build_object('ok', false, 'error', 'bad_attempt'); end if;
  select * into l from public.processing_ledger y where y.attempt = p_attempt and y.glossary_of is null;
  -- a notebook its publish did not write in: refused, no cost kept (as worker_glossary_put)
  if l.wrote_themes is not null and (p_theme is null or not (p_theme = any (l.wrote_themes))) then
    return jsonb_build_object('ok', false, 'error', 'bad_theme');
  end if;
  -- the key and the lock of worker_glossary_put: a put and a cost of one (attempt, notebook) never run at once
  g := md5('reelbook glossary ' || p_attempt::text || '/' || case when l.wrote_themes is not null then p_theme else '' end)::uuid;
  perform pg_advisory_xact_lock(hashtext('reelbook glossary attempt'), hashtext(g::text));
  select * into x from public.processing_ledger y where y.attempt = g;
  if x.attempt is not null then
    -- only this pass's own row (as worker_glossary_put): a glossary row of this attempt and request
    if x.kind is distinct from 'glossary' or x.glossary_of is distinct from p_attempt or x.request_id is distinct from p_request then
      return jsonb_build_object('ok', false, 'error', 'bad_attempt');
    end if;
    -- the key is taken: a cost only where none was reported (p10_ledger's late cost, once), never a second one
    perform public.p10_ledger(g, null, p_request, 'lost', null, false, v_cost, null);
    return jsonb_build_object('ok', true, 'kept', not x.cost_reported, 'replay', true, 'outcome', x.outcome);
  end if;
  if l.attempt is null and c.attempt = p_attempt and c.lease_until > clock_timestamp() and r.id is not null
     and r.user_id = c.user_id and r.status = 'processing' and r.processed_at is not distinct from c.claimed_at then
    return jsonb_build_object('ok', false, 'error', 'not_published');
  end if;
  if l.outcome is distinct from 'published' or l.wrote_sheets is null or c.attempt is distinct from p_attempt or r.id is null
     or r.user_id is distinct from c.user_id or l.user_id is distinct from c.user_id or r.status is distinct from 'done'
     or l.at < clock_timestamp() - interval '30 minutes' then
    v_out := 'lost'; v_ans := jsonb_build_object('ok', false, 'error', 'lease_lost');
  else
    v_out := 'failed'; v_ans := jsonb_build_object('ok', false, 'error', 'closed', 'reason', v_reason);
  end if;
  perform public.p10_ledger(g, c.user_id, p_request, v_out, case when v_out = 'lost' then 'lease_lost' else v_reason end, false, v_cost, null);
  update public.processing_ledger y set answer = v_ans, glossary_of = p_attempt where y.attempt = g;
  return jsonb_build_object('ok', true, 'kept', true, 'outcome', v_out);
end $$;

-- The worker's: its role only, when the role exists (made in the section « the server's access »).
revoke execute on function public.worker_glossary_get(uuid, uuid, text) from public, anon, authenticated, service_role;
revoke execute on function public.worker_glossary_cost(uuid, uuid, text, jsonb) from public, anon, authenticated, service_role;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'reelbook_worker') then
    execute 'grant execute on function public.worker_glossary_get(uuid, uuid, text) to reelbook_worker';
    execute 'grant execute on function public.worker_glossary_cost(uuid, uuid, text, jsonb) to reelbook_worker';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- P10 slice 2 — the owner's dashboard (lot S7; decision 21 of docs/audit-design/P10-hosted.md: « a private dashboard
-- page »). One function for the app's #settings/server page (a sub-path of #settings, which no slug can take), read
-- every 15 s while it is open:
--   account_quotas.owner  true on one row at most (the index account_quotas_one_owner): the owner's account. Set by
--     the operator only (account_quotas is written by no account), with a line that works whether the account has
--     an account_quotas row or not (its quotas, served and note kept; Codex pass 3 of #168, 3725):
--       insert into public.account_quotas (user_id, owner)
--         select id, true from auth.users where email = '<you>'
--         on conflict (user_id) do update set owner = true
--         returning user_id, owner;
--     One row back: that account is the owner. None: no account has that email.
--   owner_dashboard()  {ok: false} to every account but the owner's (owner true). For the owner, from
--     processing_ledger, request_claims and worker_settings (days and months in UTC):
--       at, paused (true when worker_settings has no row: the server then makes nothing);
--       caps: month_usd (month_cap_usd), account_day_usd (account_day_cap_usd), video_usd (video_cap_usd); never the
--         server's day cap: it is the worker's REELBOOK_DAY_CAP_USD (worker.env, 20 by default), which the database
--         cannot read;
--       spend: today_usd, month_usd (every ledger row, glossary passes and failures included: what the 780 $ count);
--       a published video, in every figure below: a request that is not a « Redo » (kind video, redo null) with a
--         published row in the period, counted once (as server/report.py); a « Redo » is no video, its dollars count
--         in the spend, in with_failures_usd and in its account's usd;
--       videos: {today, month} × {published, failed, in_progress}: published videos; requests (not a « Redo ») with a
--         failed row and none published in the period; the live leases (request_claims.lease_until in the future)
--         claimed in the period;
--       average (this month, per published video; null without one): video_usd (as `reelbook-ctl report`'s
--         avg_usd_published, server/report.py: every attempt of a published video, its « Redo » left out),
--         with_failures_usd (every video row's cost, failures, retries and « Redo » included),
--         glossary_usd (the glossary passes' cost, decision 28: apart);
--       accounts: this month's, the most spent first (200 at most): id (the first 8 characters of the account's uuid,
--         never its email), videos (its published videos), usd (all its rows), last_at (its last ledger row);
--       recent: the last 20 ledger rows: at, account (8 characters, null for a deleted account), outcome, usd, kind,
--         platform (instagram, tiktok, youtube, facebook, other; null when empty) and reason (a value requests.reason
--         or the ledger knows, else other; null when empty): codes only, whatever a row holds;
--       leases: the live ones, the oldest first: account, since (claimed_at), until (lease_until).
--     Reads only, no lock. Never the email, a URL, a slug, a note or free text.
-- Added after P10 slice 2: re-run this whole file to create it (idempotent, additive: one column, false on every row,
-- and its index). Current accounts: nothing changes; the app shows its « Server dashboard » row only when the function
-- answers ok, that is to the account the operator marked owner.
-- ---------------------------------------------------------------------------
alter table public.account_quotas add column if not exists owner boolean not null default false;
create unique index if not exists account_quotas_one_owner on public.account_quotas ((true)) where owner;

create or replace function public.owner_dashboard() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_day timestamptz := date_trunc('day', now() at time zone 'utc') at time zone 'utc';
  v_month timestamptz := date_trunc('month', now() at time zone 'utc') at time zone 'utc';
  s public.worker_settings;
  v_spend jsonb; v_videos jsonb; v_avg jsonb; v_accounts jsonb; v_recent jsonb; v_leases jsonb;
begin
  if v_uid is null or not exists (select 1 from public.account_quotas q where q.user_id = v_uid and q.owner is true) then
    return jsonb_build_object('ok', false);
  end if;
  select * into s from public.worker_settings w where w.id;
  -- One definition of a published video for every figure (Codex pass 3 of #168, 3777), as server/report.py's
  -- _video_costs: a request that is not a « Redo » (kind video, redo null) with a published row in the period, counted
  -- once whatever its rows (a retry, a give-back, a replay). A « Redo » is no video: never counted in Published, Failed
  -- or an account's videos, never in « Video »; its dollars stay in the spend, in « With failures » (every video row's
  -- dollars, failures, retries and Redos included, over the published videos) and in its account's usd. The bench's
  -- case: published at 1.00 $, then a Redo at 0.20 $ → Published 1, Video 1.00, With failures 1.20, spend 1.20.
  with m as (select * from public.processing_ledger l where l.at >= v_month),
  v as (select coalesce(x.request_id, x.attempt) as k, x.user_id,
               bool_or(x.outcome = 'published') as pub, bool_or(x.outcome = 'published' and x.at >= v_day) as pub_d,
               bool_or(x.outcome = 'failed') as fail, bool_or(x.outcome = 'failed' and x.at >= v_day) as fail_d,
               sum(x.usd) as usd
        from m x where x.kind = 'video' and x.redo is null group by 1, 2)
  select jsonb_build_object(
      'today_usd', (select coalesce(sum(y.usd), 0) from m y where y.at >= v_day),
      'month_usd', (select coalesce(sum(y.usd), 0) from m y)),
    jsonb_build_object(
      'today', jsonb_build_object(
        'published', count(*) filter (where v.pub_d),
        'failed', count(*) filter (where v.fail_d and not v.pub_d),
        'in_progress', (select count(*) from public.request_claims c where c.lease_until > now() and c.claimed_at >= v_day)),
      'month', jsonb_build_object(
        'published', count(*) filter (where v.pub),
        'failed', count(*) filter (where v.fail and not v.pub),
        'in_progress', (select count(*) from public.request_claims c where c.lease_until > now() and c.claimed_at >= v_month))),
    jsonb_build_object(
      'video_usd', round(sum(v.usd) filter (where v.pub) / nullif(count(*) filter (where v.pub), 0), 4),
      'with_failures_usd', round((select coalesce(sum(y.usd), 0) from m y where y.kind = 'video')
                                 / nullif(count(*) filter (where v.pub), 0), 4),
      'glossary_usd', round((select coalesce(sum(y.usd), 0) from m y where y.kind = 'glossary')
                            / nullif(count(*) filter (where v.pub), 0), 4)),
    (select coalesce(jsonb_agg(jsonb_build_object('id', a.id, 'videos', a.videos, 'usd', a.usd, 'last_at', a.last_at)
                               order by a.usd desc, a.last_at desc, a.id), '[]'::jsonb)
       from (select left(y.user_id::text, 8) as id,
                    (select count(*) from v p where p.user_id = y.user_id and p.pub) as videos,
                    sum(y.usd) as usd, max(y.at) as last_at
             from m y where y.user_id is not null
             group by y.user_id order by sum(y.usd) desc, max(y.at) desc limit 200) a)
    into v_spend, v_videos, v_avg, v_accounts
    from v;
  select coalesce(jsonb_agg(jsonb_build_object('at', r.at, 'account', left(r.user_id::text, 8), 'outcome', r.outcome,
      'reason', case when nullif(r.reason, '') is null then null
                     when r.reason in ('signin_required', 'quota', 'needs_computer', 'private', 'removed', 'restricted',
                                       'not_video', 'fetch_blocked', 'processing_failed', 'daily_cap', 'other', 'too_long',
                                       'lease_lost', 'not_sent', 'signed_out', 'error', 'model_failed', 'refused_here',
                                       'refused', 'busy', 'bad_doc', 'bad_merge', 'bad_theme', 'bad_attempt',
                                       'not_published', 'closed', 'too_large') then r.reason
                     else 'other' end,
      'usd', r.usd,
      'platform', case when nullif(r.platform, '') is null then null
                       when r.platform in ('instagram', 'tiktok', 'youtube', 'facebook') then r.platform else 'other' end,
      'kind', r.kind) order by r.at desc, r.attempt), '[]'::jsonb)
    into v_recent
    from (select * from public.processing_ledger l order by l.at desc, l.attempt limit 20) r;
  select coalesce(jsonb_agg(jsonb_build_object('account', left(c.user_id::text, 8), 'since', c.claimed_at, 'until', c.lease_until)
                            order by c.claimed_at, c.request_id), '[]'::jsonb)
    into v_leases
    from public.request_claims c where c.lease_until > now();
  return jsonb_build_object('ok', true, 'at', now(), 'paused', coalesce(s.paused, true),
    'caps', jsonb_build_object('month_usd', s.month_cap_usd, 'account_day_usd', s.account_day_cap_usd,
                               'video_usd', s.video_cap_usd),
    'spend', v_spend, 'videos', v_videos, 'average', v_avg,
    'accounts', v_accounts, 'recent', v_recent, 'leases', v_leases);
end $$;

-- The app's: signed-in accounts only (the function itself answers the owner alone).
revoke execute on function public.owner_dashboard() from public, anon, service_role;
grant execute on function public.owner_dashboard() to authenticated;
