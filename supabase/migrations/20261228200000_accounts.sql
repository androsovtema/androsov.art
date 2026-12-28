-- People sign in with Google and act under their own names; everything they change can be taken back.

-- The invitation is the email. The account is tied to the person once, when it is created,
-- so a later change of the email in the account opens nothing.
alter table public.people
  add column email text unique check (email = lower(email) and email like '%_@_%'),
  add column user_id uuid unique references auth.users (id) on delete set null;

-- Supabase Auth asks this before it creates an account: strangers do not get one
create function public.only_invited(event jsonb) returns jsonb
language sql stable security definer set search_path = '' as $$
  select case
    when event->'user'->'app_metadata'->>'provider' = 'google'
      and exists (select 1 from public.people where email = lower(event->'user'->>'email'))
    then '{}'::jsonb
    else '{"error": {"http_code": 403, "message": "not invited"}}'::jsonb
  end;
$$;
revoke execute on function public.only_invited(jsonb) from public, anon, authenticated, service_role;
grant execute on function public.only_invited(jsonb) to supabase_auth_admin;

create function public.link_account() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  update public.people set user_id = new.id where email = lower(new.email) and user_id is null;
  return new;
end $$;
revoke execute on function public.link_account() from public, anon, authenticated, service_role;
create trigger link_account after insert on auth.users
for each row execute function public.link_account();

-- The order of the team, as in project.json: several people may be owners
alter table public.members add column position integer not null default 0;
update public.members set position = 1 where role = 'member';

-- A comment comes either from a link or from a signed-in person of the team
alter table public.record_comments
  alter column link_id drop not null,
  add column person_id uuid references public.people (id) on delete restrict,
  add constraint record_comments_from check ((link_id is null) <> (person_id is null));
create index record_comments_person on public.record_comments (person_id, created_at desc);

-- Who made the latest change of a record: a person, and the name of the agent if it was not by hand.
-- Both are empty when the local script did it.
alter table public.records
  add column changed_by uuid references public.people (id) on delete restrict,
  add column changed_via text check (char_length(changed_via) between 1 and 100),
  -- Otherwise a removed work would come back straight to the client
  add constraint records_removed check (deleted_at is null or live is null);

create table public.journal (
  id bigint generated always as identity primary key,
  project_id uuid not null references public.projects (id) on delete restrict,
  record_id uuid references public.records (id) on delete restrict,
  person_id uuid references public.people (id) on delete restrict,
  via text check (char_length(via) between 1 and 100),
  action text not null check (action in ('create', 'save', 'publish', 'hide', 'remove', 'restore', 'done', 'undone', 'pay', 'link', 'unlink')),
  -- The version that was replaced: the draft, or for publish and hide what the client was reading.
  -- Files are named by their content and stay in place, so the old text brings its files back
  before jsonb check (jsonb_typeof(before) = 'object'),
  -- Whose work it was then and in which week: the script may move a draft, and the old text does not fit the new place
  was_person uuid,
  was_week date,
  -- What it was about when it is not a record: the week and the status of a payment
  detail text check (char_length(detail) between 1 and 200),
  created_at timestamptz not null default now()
);
create index journal_project on public.journal (project_id, id desc);
create index journal_record on public.journal (record_id, id desc);
create index journal_person on public.journal (person_id);

-- The database itself keeps the old version, so no door to the records can forget to
create function public.keep_history() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  what text;
  old_text jsonb;
begin
  if tg_op = 'INSERT' then
    what := 'create';
  elsif new.deleted_at is not null and old.deleted_at is null then
    what := 'remove'; old_text := old.draft;
  elsif new.deleted_at is null and old.deleted_at is not null then
    what := 'restore'; old_text := old.draft;
  elsif new.draft is distinct from old.draft then
    what := 'save'; old_text := old.draft;
  elsif new.live is null and old.live is not null then
    what := 'hide'; old_text := old.live;
  elsif new.live is distinct from old.live then
    what := 'publish'; old_text := old.live;
  else
    return new;
  end if;
  insert into public.journal (project_id, record_id, person_id, via, action, before, was_person, was_week)
  values (new.project_id, new.id, new.changed_by, new.changed_via, what, old_text, old.person_id, old.week);
  return new;
end $$;
revoke execute on function public.keep_history() from public, anon, authenticated, service_role;
create trigger keep_history after insert or update of draft, live, deleted_at on public.records
for each row execute function public.keep_history();

drop function public.publish_records(uuid, uuid[]);
create function public.publish_records(project uuid, ids uuid[], person uuid default null, via text default null) returns integer
language sql set search_path = '' as $$
  with changed as (
    update public.records
    set live = draft, published_at = now(), client_state = null, state_by = null, state_at = null,
      changed_by = person, changed_via = via
    where project_id = project and id = any (ids) and deleted_at is null and live is distinct from draft
    returning 1
  )
  select count(*)::integer from changed;
$$;
revoke execute on function public.publish_records(uuid, uuid[], uuid, text) from public, anon, authenticated;
grant execute on function public.publish_records(uuid, uuid[], uuid, text) to service_role;

alter table public.journal enable row level security;
revoke all on public.journal from public, anon, authenticated;
grant select, insert, update, delete on public.journal to service_role;
