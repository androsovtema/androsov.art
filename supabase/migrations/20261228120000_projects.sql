-- Project pages for clients: materials, work by weeks, plan, comments, acceptance, payments.
-- Private like the reports before: RLS is on, there are no policies, public roles have no grants.
-- Only the `project` function and the local script get in.

create table public.people (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9-]{1,40}$'),
  name text not null check (char_length(name) between 1 and 60)
);

create table public.projects (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9-]{1,40}$'),
  name text not null check (char_length(name) between 1 and 80),
  created_at timestamptz not null default now()
);

create table public.members (
  project_id uuid not null references public.projects (id) on delete restrict,
  person_id uuid not null references public.people (id) on delete restrict,
  role text not null default 'member' check (role in ('owner', 'member')),
  primary key (project_id, person_id)
);

-- The rate of a day is the latest one that started on or before it, so a new rate never touches past work
create table public.rates (
  project_id uuid not null,
  person_id uuid not null,
  from_day date not null,
  amount numeric(8, 2) not null check (amount >= 0),
  primary key (project_id, person_id, from_day),
  foreign key (project_id, person_id) references public.members (project_id, person_id) on delete restrict
);

-- One publishing rule for everything a client reads: `draft` is what we edit, `live` is what the client sees.
-- entry: { day, area, title, text, hours, note, items }, material: { title, note, cover, links, files },
-- task: { title, text, area, status, due, need, hours }
create table public.records (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null,
  person_id uuid not null,
  kind text not null check (kind in ('entry', 'material', 'task')),
  slug text not null check (slug ~ '^[a-z0-9-]{1,80}$'),
  -- Monday of the week, for entries only
  week date check (extract(isodow from week) = 1),
  position integer not null default 0,
  draft jsonb not null check (jsonb_typeof(draft) = 'object'),
  live jsonb check (jsonb_typeof(live) = 'object'),
  published_at timestamptz,
  client_state text check (client_state in ('accepted', 'changes')),
  state_by text check (char_length(state_by) between 1 and 60),
  state_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  foreign key (project_id, person_id) references public.members (project_id, person_id) on delete restrict,
  unique (project_id, slug),
  check ((kind = 'entry') = (week is not null)),
  check (client_state is null or (kind = 'entry' and live is not null))
);

create table public.project_links (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete restrict,
  -- null opens the whole project
  week date check (extract(isodow from week) = 1),
  -- a preview link shows drafts, writes nothing and always expires
  preview boolean not null default false,
  key_hash text not null unique check (key_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  expires_at timestamptz,
  disabled_at timestamptz,
  check (not preview or expires_at is not null)
);

create table public.record_comments (
  id uuid primary key default gen_random_uuid(),
  record_id uuid not null references public.records (id) on delete restrict,
  link_id uuid not null references public.project_links (id) on delete restrict,
  -- the lasting id of a picture inside the record: marks survive a new version of the file
  item text check (char_length(item) between 1 and 120),
  x numeric(5, 2) check (x between 0 and 100),
  y numeric(5, 2) check (y between 0 and 100),
  author text not null check (char_length(author) between 1 and 60),
  body text not null check (char_length(body) between 1 and 2000),
  created_at timestamptz not null default now(),
  done_at timestamptz,
  check ((item is null) = (x is null) and (x is null) = (y is null))
);

create table public.payments (
  project_id uuid not null references public.projects (id) on delete restrict,
  week date not null check (extract(isodow from week) = 1),
  status text not null default 'not_ready' check (status in ('not_ready', 'ready', 'paid')),
  -- frozen when paid, so later edits never change what was paid
  amount numeric(10, 2),
  paid_by text check (char_length(paid_by) between 1 and 60),
  paid_at timestamptz,
  primary key (project_id, week),
  check ((status = 'paid') = (amount is not null))
);

create index records_project on public.records (project_id, kind, week desc, position);
create index records_person on public.records (project_id, person_id);
create index project_links_project on public.project_links (project_id);
create index record_comments_record on public.record_comments (record_id, created_at);
create index record_comments_link on public.record_comments (link_id, created_at desc);
create index members_person on public.members (person_id);

-- Work with open comments cannot be accepted, whoever asks. The row lock taken by the update makes
-- a comment and an acceptance sent at the same moment wait for each other.
create function public.check_acceptance() returns trigger
language plpgsql set search_path = '' as $$
begin
  if exists (select 1 from public.record_comments where record_id = new.id and done_at is null) then
    raise exception 'open comments' using errcode = 'P0001';
  end if;
  return new;
end $$;

create trigger check_acceptance before update of client_state on public.records
for each row when (new.client_state = 'accepted' and old.client_state is distinct from 'accepted')
execute function public.check_acceptance();

create function public.reopen_accepted() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.done_at is null then
    update public.records
    set client_state = case client_state when 'accepted' then 'changes' else client_state end
    where id = new.record_id;
  end if;
  return new;
end $$;

-- before: the lock on the record is taken before the comment becomes visible
create trigger reopen_accepted before insert or update of done_at on public.record_comments
for each row execute function public.reopen_accepted();

alter table public.people enable row level security;
alter table public.projects enable row level security;
alter table public.members enable row level security;
alter table public.rates enable row level security;
alter table public.records enable row level security;
alter table public.project_links enable row level security;
alter table public.record_comments enable row level security;
alter table public.payments enable row level security;

revoke all on public.people, public.projects, public.members, public.rates, public.records,
  public.project_links, public.record_comments, public.payments from public, anon, authenticated;
grant select, insert, update, delete on public.people, public.projects, public.members, public.rates,
  public.records, public.project_links, public.record_comments, public.payments to service_role;
revoke execute on function public.check_acceptance(), public.reopen_accepted() from public, anon, authenticated;

insert into storage.buckets (id, name, public, file_size_limit)
values ('projects', 'projects', false, 52428800);
