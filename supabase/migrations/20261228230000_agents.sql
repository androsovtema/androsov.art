-- Agents of the team: the rules they work by and what the history says about them.

-- Kept here and not in the repository, which is public. project_id is empty in the rules for all projects.
-- `questions`: when the pattern is found in a text, the agent has to ask its person: [{"pattern": "...", "about": "..."}]
create table public.agent_rules (
  id uuid primary key default gen_random_uuid(),
  project_id uuid references public.projects (id) on delete restrict,
  rules text not null check (char_length(rules) between 1 and 20000),
  questions jsonb not null default '[]' check (jsonb_typeof(questions) = 'array'),
  updated_at timestamptz not null default now(),
  constraint agent_rules_project unique nulls not distinct (project_id)
);
alter table public.agent_rules enable row level security;
revoke all on public.agent_rules from public, anon, authenticated;
grant select, insert, update, delete on public.agent_rules to service_role;

-- reply: the team answered a comment. allow: the person let a text through after the server had asked
alter table public.journal drop constraint journal_action_check;
alter table public.journal add constraint journal_action_check check (action in
  ('create', 'save', 'publish', 'hide', 'remove', 'restore', 'done', 'undone', 'reply', 'allow', 'pay', 'link', 'unlink'));

-- Every change of the content gives a record a new version, whoever makes it: the page, an agent or the script.
-- What the client says about it does not
create function public.stamp_record() returns trigger language plpgsql set search_path = '' as $$
begin
  new.updated_at := clock_timestamp();
  return new;
end $$;
revoke execute on function public.stamp_record() from public, anon, authenticated;
create trigger stamp_record before update on public.records for each row
  when ((old.draft, old.live, old.week, old.person_id, old.deleted_at) is distinct from (new.draft, new.live, new.week, new.person_id, new.deleted_at))
  execute function public.stamp_record();

-- `stamps`: the versions somebody has looked at, in the order of `ids`. If one has changed since, nothing is shown
drop function public.publish_records(uuid, uuid[], uuid, text);
create function public.publish_records(project uuid, ids uuid[], person uuid default null, via text default null, stamps timestamptz[] default null)
returns integer language plpgsql set search_path = '' as $$
declare
  shown integer;
begin
  perform 1 from public.records where project_id = project and id = any (ids) order by id for update;
  if stamps is not null and exists (
    select 1 from unnest(ids, stamps) as asked (id, stamp)
    left join public.records as r on r.id = asked.id and r.project_id = project and r.deleted_at is null
    where r.updated_at is distinct from asked.stamp
  ) then
    raise exception 'changed' using errcode = 'P0001';
  end if;
  update public.records
  set live = draft, published_at = now(), client_state = null, state_by = null, state_at = null,
    changed_by = person, changed_via = via
  where project_id = project and id = any (ids) and deleted_at is null and live is distinct from draft;
  get diagnostics shown = row_count;
  return shown;
end $$;
revoke execute on function public.publish_records(uuid, uuid[], uuid, text, timestamptz[]) from public, anon, authenticated;
grant execute on function public.publish_records(uuid, uuid[], uuid, text, timestamptz[]) to service_role;
