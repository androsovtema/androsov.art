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
