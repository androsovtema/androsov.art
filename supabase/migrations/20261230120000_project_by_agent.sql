-- An agent starts a project too, after its person has said yes, and every project has notes for the agents.

-- Where the files and the tables are, what is important to know. For the team only
alter table public.projects add column context text not null default '' check (char_length(context) <= 4000);

-- The same as before, and also: `via`, the agent it was done through, and `new_context`, null when it is not to change
drop function public.set_project(uuid, uuid, text, text, text, jsonb, uuid[], text[]);
create function public.set_project(project uuid, person uuid, new_slug text, new_name text, new_client text, crew jsonb, gone uuid[], notes text[],
  new_context text default null, via text default null)
returns void language plpgsql set search_path = '' as $$
declare
  mate record;
begin
  if new_slug is not null then
    insert into public.projects (id, slug, name, client, context) values (project, new_slug, new_name, new_client, coalesce(new_context, ''));
    insert into public.members (project_id, person_id, role) values (project, person, 'owner');
  else
    -- Also a lock: two owners who save at the same moment go one after the other
    update public.projects
    set name = coalesce(new_name, name), client = coalesce(new_client, client), context = coalesce(new_context, context) where id = project;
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
  insert into public.journal (project_id, person_id, via, action, detail) select project, person, via, 'project', note from unnest(notes) as note;
end $$;
revoke execute on function public.set_project(uuid, uuid, text, text, text, jsonb, uuid[], text[], text, text) from public, anon, authenticated;
grant execute on function public.set_project(uuid, uuid, text, text, text, jsonb, uuid[], text[], text, text) to service_role;
