-- The team manages a project from the same page, through a link of its own kind.

-- The client's name as the page says it: "we wait for ..."
alter table public.projects add column client text check (char_length(client) between 1 and 60);

-- Sees drafts and changes everything on the page, so like a preview it always expires
alter table public.project_links add column manage boolean not null default false;
alter table public.project_links add constraint project_links_manage
  check (not manage or (expires_at is not null and week is null and not preview));

-- Set when a draft is edited on the page: the local script must not overwrite it silently
alter table public.records add column edited_at timestamptz;

-- One statement for any number of records, so the client never sees a half-published week
create function public.publish_records(project uuid, ids uuid[]) returns integer
language sql set search_path = '' as $$
  with changed as (
    update public.records
    set live = draft, published_at = now(), client_state = null, state_by = null, state_at = null
    where project_id = project and id = any (ids) and deleted_at is null and live is distinct from draft
    returning 1
  )
  select count(*)::integer from changed;
$$;

revoke execute on function public.publish_records(uuid, uuid[]) from public, anon, authenticated;
grant execute on function public.publish_records(uuid, uuid[]) to service_role;
