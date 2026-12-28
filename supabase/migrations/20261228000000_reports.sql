-- Client reports: private tables and private pictures.
-- Nothing here is reachable with a public key: RLS is on, there are no policies,
-- and the public roles have no grants. Only the `report` function and the local script get in.

create table public.clients (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9-]{1,40}$'),
  name text not null check (char_length(name) between 1 and 80),
  created_at timestamptz not null default now()
);

create table public.weeks (
  id uuid primary key default gen_random_uuid(),
  client_id uuid not null references public.clients (id) on delete restrict,
  date_from date not null,
  date_to date not null check (date_to >= date_from),
  sections jsonb not null check (jsonb_typeof(sections) = 'array'),
  updated_at timestamptz not null default now(),
  unique (client_id, date_from),
  unique (id, client_id)
);

-- A link opens every week of a client (week_id is null) or a single week.
-- Only the SHA-256 of the key is stored.
create table public.links (
  id uuid primary key default gen_random_uuid(),
  client_id uuid not null references public.clients (id) on delete restrict,
  week_id uuid,
  key_hash text not null unique check (key_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  disabled_at timestamptz,
  foreign key (week_id, client_id) references public.weeks (id, client_id) on delete restrict
);

create table public.comments (
  id uuid primary key default gen_random_uuid(),
  week_id uuid not null references public.weeks (id) on delete restrict,
  link_id uuid not null references public.links (id) on delete restrict,
  section text not null check (char_length(section) between 1 and 200),
  file text check (char_length(file) <= 200),
  -- percent of the picture size
  x numeric(5, 2) check (x between 0 and 100),
  y numeric(5, 2) check (y between 0 and 100),
  author text not null check (char_length(author) between 1 and 60),
  body text not null check (char_length(body) between 1 and 2000),
  created_at timestamptz not null default now(),
  done_at timestamptz,
  -- a mark needs a picture and both coordinates; a comment on a block has none of them
  check ((file is null) = (x is null) and (x is null) = (y is null))
);

create index weeks_client on public.weeks (client_id, date_from desc);
create index links_client on public.links (client_id);
create index links_week on public.links (week_id, client_id);
create index comments_week on public.comments (week_id, created_at);
create index comments_link on public.comments (link_id, created_at desc);

alter table public.clients enable row level security;
alter table public.weeks enable row level security;
alter table public.links enable row level security;
alter table public.comments enable row level security;

revoke all on public.clients, public.weeks, public.links, public.comments from public, anon, authenticated;
grant select, insert, update, delete on public.clients, public.weeks, public.links, public.comments to service_role;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('reports', 'reports', false, 20971520, array['image/jpeg', 'image/png', 'image/webp']);
