-- A project is started and changed by hand on the page: its name, the client, who works on it and for how much.

-- project: something about the project itself, `detail` says what in words
alter table public.journal drop constraint journal_action_check;
alter table public.journal add constraint journal_action_check check (action in
  ('create', 'save', 'publish', 'hide', 'remove', 'restore', 'done', 'undone', 'reply', 'allow', 'pay', 'link', 'unlink', 'project'));

-- All of it or nothing. With `new_slug` it is a new project, and it belongs to the person who starts it.
-- `crew`: who joins or gets another rate, [{"id", "joins", "rate", "since"}]. A rate replaces everything set from the day
-- `since` on; the database refuses a rate of somebody who is not here.
-- `gone`: who leaves; the database refuses while they have records here. `notes`: what the history says
create function public.set_project(project uuid, person uuid, new_slug text, new_name text, new_client text, crew jsonb, gone uuid[], notes text[])
returns void language plpgsql set search_path = '' as $$
declare
  mate record;
begin
  if new_slug is not null then
    insert into public.projects (id, slug, name, client) values (project, new_slug, new_name, new_client);
    insert into public.members (project_id, person_id, role) values (project, person, 'owner');
  else
    -- Also a lock: two owners who save at the same moment go one after the other
    update public.projects set name = coalesce(new_name, name), client = coalesce(new_client, client) where id = project;
    -- The one before may have taken this person out, and a project must not be left without people
    if not exists (select from public.members where project_id = project and person_id = person and role = 'owner') then
      raise insufficient_privilege;
    end if;
  end if;
  for mate in select * from jsonb_to_recordset(crew) as one (id uuid, joins boolean, rate numeric, since date) loop
    if mate.joins then
      insert into public.members (project_id, person_id, role, position)
      select project, mate.id, 'owner', max(m.position) + 1 from public.members as m where m.project_id = project
      on conflict do nothing;
    end if;
    if mate.rate is not null then
      delete from public.rates where project_id = project and person_id = mate.id and from_day >= mate.since;
      insert into public.rates (project_id, person_id, from_day, amount) values (project, mate.id, mate.since, mate.rate);
    end if;
  end loop;
  delete from public.rates where project_id = project and person_id = any (gone);
  delete from public.members where project_id = project and person_id = any (gone);
  insert into public.journal (project_id, person_id, action, detail) select project, person, 'project', note from unnest(notes) as note;
end $$;
revoke execute on function public.set_project(uuid, uuid, text, text, text, jsonb, uuid[], text[]) from public, anon, authenticated;
grant execute on function public.set_project(uuid, uuid, text, text, text, jsonb, uuid[], text[]) to service_role;
