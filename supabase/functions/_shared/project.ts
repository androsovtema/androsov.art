// What can be done with a project and who may do it. Every door (the page, the agents) goes through here,
// so the rules are the same for all of them. Clients get published content, never drafts.
// The team sees drafts and publishes, but never accepts or pays for the client.
import { db } from './db.ts';
import { arrangeItems, changeItems, coverOf, type Item, Problem, uploadsFor } from './items.ts';

const FILE_SECONDS = 60 * 60;
const COMMENTS_PER_MINUTE = 10;
const COMMENTS_PER_RECORD = 300;
const DAY_MS = 24 * 60 * 60 * 1000;
/** For so long a replaced or removed version can be brought back */
const KEEP_DAYS = 30;

interface Content {
  title: string;
  day?: string | null;
  hours?: number;
  note?: string;
  items?: Item[];
  cover?: { file: string };
}
interface Row {
  id: string;
  kind: 'entry' | 'material' | 'task';
  week: string | null;
  person_id: string;
  draft: Content;
  live: Content | null;
  client_state: string | null;
  state_by: string | null;
  state_at: string | null;
  published_at: string | null;
  updated_at: string;
  members: { people: { name: string } };
}
/** Somebody of the team in one project */
interface Person {
  id: string;
  name: string;
  role: 'owner' | 'member';
}
/** Who is asking and what they may see */
export interface Access {
  project_id: string;
  /** `context`: notes of the team for the agents, never for a client */
  projects: { name: string; client: string | null; context: string };
  /** null opens the whole project */
  week: string | null;
  /** sees drafts, writes nothing */
  preview: boolean;
  /** changes the project: only for the team */
  manage: boolean;
  /** null when a person has signed in */
  link: string | null;
  /** who of the team acts; null for clients. The team's own link acts as the first of them */
  person: Person | null;
  /** the name of the agent when it is not the person's own hand */
  via: string | null;
}
interface Rate {
  person_id: string;
  from_day: string;
  amount: number;
}
interface Payment {
  week: string;
  status: 'not_ready' | 'ready' | 'paid';
  amount: number | null;
  paid_by: string | null;
  paid_at: string | null;
}
export type Input = Record<string, unknown>;
export type Result = { status: number; body?: unknown };

export const NOT_FOUND: Result = { status: 404, body: {} };
const BAD: Result = { status: 400, body: {} };
const FORBIDDEN: Result = { status: 403, body: {} };
const CHANGED: Result = { status: 409, body: {} };

/** Unwraps a database answer; details go to the log, never to the visitor */
function must<T>({ data, error }: { data: T; error: unknown }): NonNullable<T> {
  if (error) throw error;
  return data as NonNullable<T>;
}

const isUuid = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
const isDay = (value: unknown): value is string =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value)) &&
  new Date(value).toISOString().startsWith(value);
const isPercent = (value: unknown): value is number => typeof value === 'number' && value >= 0 && value <= 100;

function cleanText(value: unknown, limit: number) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').trim();
  return text && text.length <= limit ? text : null;
}

async function hashOf(key: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

const MEMBER = 'role, people!inner(id, name)';
type MemberRow = { role: Person['role']; people: { id: string; name: string } };
const memberOf = ({ role, people }: MemberRow): Person => ({ ...people, role });

/** In the order of project.json */
async function findTeam(project_id: string) {
  const rows = must(await db.from('members').select(MEMBER).eq('project_id', project_id).order('position'));
  return (rows as unknown as MemberRow[]).map(memberOf);
}

/** A wrong, missing, expired or disabled key opens nothing, and the answer does not say which it was */
export async function accessByKey(key: unknown): Promise<Access | null> {
  if (typeof key !== 'string' || !/^[\w-]{43}$/.test(key)) return null;
  const { data, error } = await db
    .from('project_links')
    .select('id, project_id, week, preview, manage, projects!inner(name, client, context)')
    .eq('key_hash', await hashOf(key))
    .is('disabled_at', null)
    .or(`expires_at.is.null,expires_at.gt.${new Date().toISOString()}`)
    .maybeSingle();
  if (error) throw error;
  if (!data) return null;
  const { id, ...rest } = data as unknown as { id: string } & Pick<Access, 'project_id' | 'projects' | 'week' | 'preview' | 'manage'>;
  return { ...rest, link: id, person: rest.manage ? (await findTeam(rest.project_id))[0] ?? null : null, via: null };
}

/** `person` is null when the account belongs to nobody we have invited */
export interface Account {
  person: { id: string; name: string } | null;
  /** the application that signed in for the person, null for our own page */
  agent: string | null;
}

/** Asks Supabase Auth itself and not only the signature: an account that was signed out or disconnected is refused at once */
export async function accountOf(token: unknown): Promise<Account | null> {
  if (typeof token !== 'string' || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) return null;
  const { data, error } = await db.auth.getUser(token);
  if (error) {
    if (error.status && error.status < 500) return null;
    throw error;
  }
  const claims = JSON.parse(atob(token.split('.')[1]!.replaceAll('-', '+').replaceAll('_', '/')));
  const person = await db.from('people').select('id, name').eq('user_id', data.user.id).not('email', 'is', null).maybeSingle();
  if (person.error) throw person.error;
  return { person: person.data, agent: typeof claims.client_id === 'string' ? claims.client_id : null };
}

/** The projects of a person and nothing about the others */
export async function projectsOf(person: { id: string }) {
  const rows = must(
    await db.from('members').select('role, projects!inner(slug, name, client)').eq('person_id', person.id),
  ) as unknown as { role: Person['role']; projects: { slug: string; name: string; client: string | null } }[];
  return rows.map(({ role, projects }) => ({ ...projects, role })).sort((a, b) => a.name.localeCompare(b.name));
}

/** Whom this person works with already, this person first: only they can be asked into another project */
export async function matesOf(person: { id: string; name: string }) {
  const own = must(await db.from('members').select('project_id').eq('person_id', person.id)).map((row) => row.project_id);
  const rows = must(
    // Without an email the way in is closed for them
    await db.from('members').select('people!inner(id, name)').in('project_id', own).not('people.email', 'is', null).limit(1000),
  ) as unknown as { people: { id: string; name: string } }[];
  const others = new Map(rows.map(({ people }) => [people.id, people]));
  others.delete(person.id);
  return [{ id: person.id, name: person.name }, ...[...others.values()].sort((a, b) => a.name.localeCompare(b.name))];
}

export async function accessOf(person: { id: string; name: string }, slug: unknown, via: string | null = null): Promise<Access | null> {
  if (typeof slug !== 'string') return null;
  const { data, error } = await db
    .from('members')
    .select('role, project_id, projects!inner(slug, name, client, context)')
    .eq('person_id', person.id)
    .eq('projects.slug', slug)
    .maybeSingle();
  if (error) throw error;
  if (!data) return null;
  const { role, project_id, projects } = data as unknown as { role: Person['role']; project_id: string; projects: Access['projects'] };
  return {
    project_id, projects: { name: projects.name, client: projects.client, context: projects.context },
    week: null, preview: false, manage: true, link: null, person: { ...person, role }, via,
  };
}

const seesDrafts = (access: Access) => access.preview || access.manage;
const isOwner = (access: Access) => access.person?.role === 'owner';
/** An owner changes everything, a member their own works and what is common: tasks and materials */
const mayChange = (access: Access, row: Pick<Row, 'kind' | 'person_id'>) =>
  access.manage && (isOwner(access) || row.kind !== 'entry' || row.person_id === access.person?.id);
/** Goes into every change of a record: the database writes the history from it */
const authorOf = (access: Access) => ({ changed_by: access.person?.id ?? null, changed_via: access.via });

/** Records that may be seen. Everything else in this file goes through here */
async function findRecords(access: Access, filter: { id?: string; week?: string } = {}) {
  let query = db
    .from('records')
    .select('id, kind, week, person_id, draft, live, client_state, state_by, state_at, published_at, updated_at, members!inner(people!inner(name))')
    .eq('project_id', access.project_id)
    .is('deleted_at', null)
    .order('week', { ascending: false, nullsFirst: true })
    .order('position')
    .order('created_at')
    .limit(1000);
  if (!seesDrafts(access)) query = query.not('live', 'is', null);
  if (access.week) query = query.eq('kind', 'entry').eq('week', access.week);
  if (filter.id) query = query.eq('id', filter.id);
  if (filter.week) query = query.eq('week', filter.week);
  return must(await query) as unknown as Row[];
}

const contentOf = (access: Access, row: Row): Content => (seesDrafts(access) ? row.draft : row.live!);

async function signFiles(access: Access, rows: Row[]) {
  const files = [
    ...new Set(
      rows.flatMap((row) => {
        const { items = [], cover } = contentOf(access, row);
        const pictures = items.flatMap((item) => (item.type === 'image' ? [item.picture, item.before] : []));
        return [
          cover?.file,
          ...items.map((item) => (item.type === 'file' ? item.file : undefined)),
          ...pictures.flatMap((picture) => [picture?.file, picture?.thumb, picture?.original]),
        ].filter((file) => file !== undefined);
      }),
    ),
  ];
  if (!files.length) return {};
  const signed = must(
    await db.storage.from('projects').createSignedUrls(files.map((file) => `${access.project_id}/${file}`), FILE_SECONDS),
  );
  return Object.fromEntries(signed.map((entry, index) => [files[index], entry.signedUrl]));
}

const round = (hours: number) => Math.round(hours * 100) / 100;

/** What an hour of this person cost on that day */
const rateOn = (rates: Rate[], person_id: string, day: string) =>
  rates
    .filter((one) => one.person_id === person_id && one.from_day <= day)
    .reduce<Rate | null>((latest, one) => (latest && latest.from_day > one.from_day ? latest : one), null);

/** Money for a week, or null while some rate is not set */
function weekAmount(access: Access, rows: Row[], rates: Rate[]) {
  let cents = 0;
  for (const row of rows) {
    const { hours = 0, day } = contentOf(access, row);
    if (!hours) continue;
    // Work without an exact day counts by the first day of its week
    const rate = rateOn(rates, row.person_id, day ?? row.week!);
    if (!rate) return null;
    cents += Math.round(hours * Number(rate.amount) * 100);
  }
  return cents / 100;
}

const findRates = async (access: Access) =>
  must(await db.from('rates').select('person_id, from_day, amount').eq('project_id', access.project_id)) as Rate[];

/** Weeks where some work is still a draft: their sum is not final */
async function findUnfinishedWeeks(access: Access) {
  const rows = must(
    await db.from('records').select('week').eq('project_id', access.project_id).eq('kind', 'entry')
      .is('live', null).is('deleted_at', null).limit(1000),
  );
  return new Set(rows.map((row) => row.week as string));
}

/** A week is ready by itself once it is over, all its work is published and there is something to pay; a status set by hand is stronger */
function statusOf(week: string, payment: Payment | undefined, unfinished: Set<string>, amount: number | null) {
  if (payment) return payment.status;
  const isOver = Date.now() >= Date.parse(week) + 7 * DAY_MS;
  return isOver && !unfinished.has(week) && amount ? 'ready' : 'not_ready';
}

/** The client pays for the whole week: while some work of it is not shown, there is nothing to pay yet */
const isHeldBack = (access: Access, week: string, unfinished: Set<string>) => !seesDrafts(access) && unfinished.has(week);

const COMMENT_FIELDS = 'id, record_id, item, x, y, author, body, created_at, done_at';
const COMMENT_ROW = `${COMMENT_FIELDS}, person_id, project_links(manage)`;
// deno-lint-ignore no-explicit-any
const commentOf = ({ project_links, person_id, records: _, ...comment }: any) => ({ ...comment, team: Boolean(person_id ?? project_links?.manage) });

const differenceOf = (live: Content, draft: Content) =>
  [...new Set([...Object.keys(live), ...Object.keys(draft)] as (keyof Content)[])]
    .filter((name) => JSON.stringify(live[name] ?? '') !== JSON.stringify(draft[name] ?? ''));

/** The time spent is shown to the team only; the client gets how the week was divided */
function forReader(access: Access, row: Row, weekHours: number) {
  const { hours: written, note, ...rest } = contentOf(access, row);
  const hours = written ?? 0;
  // The note of a material is its caption, the note of a work is about its time
  if (row.kind !== 'entry') return { ...rest, note };
  return {
    ...rest,
    share: weekHours ? Math.round((hours / weekHours) * 1000) / 1000 : 0,
    // Left out when nobody has written it yet: that is not «no time was spent»
    ...(access.manage && { hours: written, note }),
  };
}

async function open(access: Access): Promise<Result> {
  const withMoney = !access.week;
  const [rows, rates, payments, unfinished, team] = await Promise.all([
    findRecords(access),
    withMoney ? findRates(access) : [],
    withMoney
      ? db.from('payments').select('week, status, amount, paid_by, paid_at').eq('project_id', access.project_id)
        .then((answer) => must(answer) as Payment[])
      : [],
    findUnfinishedWeeks(access),
    findTeam(access.project_id),
  ]);
  const weeks = [...new Set(rows.flatMap((row) => row.week ?? []))];
  const isFirstScreen = (row: Row) => row.kind === 'material' || row.week === weeks[0];

  const [comments, files] = await Promise.all([
    rows.length
      ? db
        .from('record_comments')
        .select(`${COMMENT_ROW}, records!inner(project_id)`)
        .eq('records.project_id', access.project_id)
        // The database gives 1000 rows at most: the newest matter more
        .order('created_at', { ascending: false })
        .limit(1000)
        .then(must)
      : [],
    signFiles(access, rows.filter(isFirstScreen)),
  ]);
  const visible = new Set(rows.map((row) => row.id));
  const hoursIn = (some: Row[]) => some.reduce((sum, row) => sum + (contentOf(access, row).hours ?? 0), 0);
  const weekHours = new Map(weeks.map((week) => [week, hoursIn(rows.filter((row) => row.week === week))]));
  const today = new Date().toISOString().slice(0, 10);
  const rateFor = (id: string) => {
    const rate = rateOn(rates, id, today);
    return rate ? { rate: Number(rate.amount), since: rate.from_day } : { rate: null, since: null };
  };

  return {
    status: 200,
    body: {
      project: access.projects.name,
      client: clientOf(access),
      team: team.map(({ name }) => name),
      preview: access.preview,
      manage: access.manage,
      ...(access.manage && {
        me: access.person?.name ?? null,
        owner: isOwner(access),
        crew: team.map(({ id, name }) => ({ id, name, ...rateFor(id) })),
        context: access.projects.context,
      }),
      weeks: weeks.map((week) => {
        if (!withMoney) return { from: week, payment: null };
        const payment = payments.find((one) => one.week === week);
        const own = rows.filter((row) => row.week === week);
        const earned = weekAmount(access, own, rates);
        const known = statusOf(week, payment, unfinished, earned);
        const status = known === 'ready' && isHeldBack(access, week, unfinished) ? 'not_ready' : known;
        const amount = status === 'paid' ? Number(payment!.amount) : earned;
        // The client meets a sum only where there is something to pay
        const showsMoney = access.manage || status === 'ready';
        const partOf = ({ id, name }: Person) => {
          const theirs = own.filter((row) => row.person_id === id);
          // The time was changed after the payment: how that sum was divided is no longer known
          return { name, hours: round(hoursIn(theirs)), amount: amount === earned ? weekAmount(access, theirs, rates) : null };
        };
        return {
          from: week,
          payment: {
            status,
            amount: showsMoney ? amount : null,
            hours: access.manage ? round(weekHours.get(week)!) : null,
            ...(access.manage && { parts: team.map(partOf).filter(({ hours }) => hours) }),
            paid_by: payment?.paid_by ?? null,
            paid_at: payment?.paid_at ?? null,
          },
        };
      }),
      records: rows.map((row) => ({
        id: row.id,
        kind: row.kind,
        week: row.week,
        person: row.members.people.name,
        content: forReader(access, row, weekHours.get(row.week ?? '') ?? 0),
        state: row.client_state,
        state_by: row.state_by,
        state_at: row.state_at,
        version: row.published_at,
        ...(access.manage && { mine: mayChange(access, row), stamp: row.updated_at, changed: row.live && differenceOf(row.live, row.draft) }),
        ...(seesDrafts(access) && {
          draft: !row.live ? 'new' : JSON.stringify(row.live) === JSON.stringify(row.draft) ? null : 'changed',
        }),
      })),
      comments: comments
        .filter((comment) => visible.has(comment.record_id))
        .reverse()
        .map(commentOf),
      files,
    },
  };
}

const clientOf = (access: Access) => access.projects.client ?? 'Клиент';

/** The name is optional: whoever holds the link speaks for the client or for the team */
function signatureOf(access: Access, input: Input) {
  if (access.person) return access.person.name;
  return cleanText(input.author, 60) ?? clientOf(access);
}

const stateColumns = ({ state, ...rest }: { state: string | null; state_by: string | null; state_at: string | null }) => ({
  client_state: state,
  ...rest,
});

async function addComment(access: Access, input: Input): Promise<Result> {
  if (!isUuid(input.record)) return NOT_FOUND;
  const [row] = await findRecords(access, { id: input.record });
  if (!row) return NOT_FOUND;

  const author = signatureOf(access, input);
  const body = cleanText(input.body, 2000);
  if (!body) return BAD;

  const place: { item: string | null; x: number | null; y: number | null } = { item: null, x: null, y: null };
  if (input.item != null) {
    const known = contentOf(access, row).items?.some((item) => item.type === 'image' && item.id === input.item);
    if (!known || !isPercent(input.x) || !isPercent(input.y)) return BAD;
    Object.assign(place, { item: input.item, x: input.x, y: input.y });
  }

  const from = access.link ? { link_id: access.link } : { person_id: access.person!.id };
  const minuteAgo = new Date(Date.now() - 60_000).toISOString();
  const count = { count: 'exact', head: true } as const;
  const [recent, total] = await Promise.all([
    db.from('record_comments').select('id', count).match(from).gte('created_at', minuteAgo),
    db.from('record_comments').select('id', count).eq('record_id', row.id),
  ]);
  if (recent.error || total.error) throw recent.error ?? total.error;
  if (recent.count! >= COMMENTS_PER_MINUTE || total.count! >= COMMENTS_PER_RECORD) return { status: 429, body: {} };

  // The state goes first: if the comment then fails, sending again repeats nothing
  let state = { state: row.client_state, state_by: row.state_by, state_at: row.state_at };
  if (input.changes === true && row.kind === 'entry' && !access.manage) {
    state = { state: 'changes', state_by: author, state_at: new Date().toISOString() };
    must(await db.from('records').update(stateColumns(state)).eq('id', row.id).select('id'));
  }
  const comment = must(
    await db
      .from('record_comments')
      // What the team writes asks nothing of the team, so it is never an open comment
      .insert({ record_id: row.id, ...from, author, body, ...place, ...(access.manage && { done_at: new Date().toISOString() }) })
      .select(COMMENT_ROW)
      .single(),
  );
  // The database takes an acceptance back when a comment arrives
  if (state.state === 'accepted' && !access.manage) state.state = 'changes';
  return { status: 201, body: { comment: commentOf(comment), ...state } };
}

async function accept(access: Access, input: Input): Promise<Result> {
  if (!isUuid(input.record)) return NOT_FOUND;
  const [row] = await findRecords(access, { id: input.record });
  if (!row || row.kind !== 'entry') return NOT_FOUND;
  if (typeof input.version !== 'string') return BAD;
  const author = signatureOf(access, input);

  // Only the version on the client's screen can be accepted
  if (input.version !== row.published_at) return CHANGED;
  const change = { state: 'accepted', state_by: author, state_at: new Date().toISOString() };
  const { data, error } = await db
    .from('records')
    .update(stateColumns(change))
    .eq('id', row.id)
    .eq('published_at', input.version)
    .select('id');
  if (error?.code === 'P0001') return CHANGED;
  if (error) throw error;
  return data.length ? { status: 200, body: change } : CHANGED;
}

async function markPaid(access: Access, input: Input): Promise<Result> {
  if (access.week || !isDay(input.week)) return NOT_FOUND;
  const [rows, rates, unfinished, known] = await Promise.all([
    findRecords(access, { week: input.week }),
    findRates(access),
    findUnfinishedWeeks(access),
    db.from('payments').select('*').eq('project_id', access.project_id).eq('week', input.week).maybeSingle(),
  ]);
  if (known.error) throw known.error;
  const amount = weekAmount(access, rows, rates);
  if (!rows.length || amount === null || isHeldBack(access, input.week, unfinished) || statusOf(input.week, known.data ?? undefined, unfinished, amount) !== 'ready') return CHANGED;
  // The client confirms the sum on the screen; if it has changed meanwhile, the page must reload
  if (input.amount !== amount) return CHANGED;

  const paid = { status: 'paid', amount, paid_by: signatureOf(access, input), paid_at: new Date().toISOString() };
  const marking = known.data
    ? db.from('payments').update(paid).eq('project_id', access.project_id).eq('week', input.week).eq('status', 'ready')
    : db.from('payments').insert({ ...paid, project_id: access.project_id, week: input.week });
  const { data, error } = await marking.select('status, amount, paid_by, paid_at');
  // Two people pressed at the same moment: the first one is written down
  if (error?.code === '23505') return CHANGED;
  if (error) throw error;
  return data.length ? { status: 200, body: { payment: { ...data[0], amount: null, hours: null } } } : CHANGED;
}

// ---------- the team's own actions ----------

/** What is written down besides the changes of records: those the database writes itself */
export async function log(access: Access, action: string, more: { record_id?: string; detail?: string } = {}) {
  must(
    await db.from('journal')
      .insert({ project_id: access.project_id, person_id: access.person?.id ?? null, via: access.via, action, ...more })
      .select('id'),
  );
}

/** One record the team may change, or the refusal */
async function findOwn(access: Access, id: unknown): Promise<Row | Result> {
  if (!isUuid(id)) return NOT_FOUND;
  const [row] = await findRecords(access, { id });
  if (!row) return NOT_FOUND;
  return mayChange(access, row) ? row : FORBIDDEN;
}
const isRefusal = (answer: object): answer is Result => typeof (answer as Result).status === 'number';

/**
 * Changes one record; the history gets the name of who did it. `hidden`: only if the client does not see it.
 * `stamp`: only the version that was read, somebody else may be writing at this very moment.
 * Answers with the new version, or with nothing when it was not allowed
 */
async function change(access: Access, id: string, columns: Record<string, unknown>, { hidden = false, stamp = '' } = {}) {
  let query = db.from('records').update({ ...columns, ...authorOf(access) }).eq('project_id', access.project_id).eq('id', id);
  if (hidden) query = query.is('live', null);
  if (stamp) query = query.eq('updated_at', stamp);
  return must(await query.select('updated_at'))[0]?.updated_at as string | undefined;
}

const TASK_STATUSES = ['doing', 'next', 'waiting', 'paused', 'done'];
/** What may be written and how long it may be */
const EDITABLE: Record<Row['kind'], Record<string, number>> = {
  entry: { title: 200, text: 3000, area: 60, note: 100 },
  material: { title: 100, note: 200 },
  task: { title: 200, text: 1000, need: 300, due: 100, area: 60, source: 100 },
};
/** A new record before anything is written in it. The time is not here: nobody has named it yet */
const BLANK: Record<Row['kind'], Omit<Content, 'title'> & Record<string, unknown>> = {
  entry: { day: null, area: '', text: '', note: '', items: [] },
  material: { note: '', items: [] },
  task: { text: '', area: '', status: 'next', due: '', need: '', source: '', answers: [] },
};

function mondayOf(day: string) {
  const date = new Date(day);
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  return date.toISOString().slice(0, 10);
}

/** The pictures with marks of the client, also those that are gone: a new picture must not get their marks */
async function markedIn(record: string) {
  const rows = must(await db.from('record_comments').select('item').eq('record_id', record).not('item', 'is', null));
  return new Set(rows.map((row) => row.item as string));
}

/** The changed parts of a draft, or null when something does not fit */
async function changesOf(access: Access, kind: Row['kind'], old: Partial<Content>, input: Input, marked = new Set<string>()) {
  const changes: Record<string, unknown> = {};
  const fields = Object(input.fields) as Input;
  for (const [name, limit] of Object.entries(EDITABLE[kind])) {
    if (!(name in fields)) continue;
    const value = fields[name] === '' ? '' : cleanText(fields[name], limit);
    if (value === null || (name === 'title' && !value)) return null;
    changes[name] = value;
  }
  if (kind === 'entry') {
    if ('hours' in fields) {
      const { hours } = fields;
      if (hours !== null && !(typeof hours === 'number' && hours >= 0 && hours <= 100)) return null;
      // Without a value it leaves the draft: nobody has written the time yet
      changes.hours = hours === null ? undefined : Math.round(hours * 100) / 100;
    }
    if ('day' in fields) {
      if (!isDay(fields.day)) return null;
      changes.day = fields.day;
    }
  }
  if (kind === 'task') {
    if ('status' in fields) {
      if (!TASK_STATUSES.includes(fields.status as string)) return null;
      changes.status = fields.status;
    }
    if ('answers' in fields) {
      const answers = Array.isArray(fields.answers) && fields.answers.length <= 6 ? fields.answers.map((one) => cleanText(one, 60)) : [null];
      if (answers.includes(null)) return null;
      changes.answers = answers;
    }
  } else if (input.items !== undefined) {
    changes.items = await arrangeItems(access.project_id, old.items ?? [], input.items, marked);
  } else if (input.add !== undefined || input.remove !== undefined) {
    changes.items = await changeItems(access.project_id, old.items ?? [], input, marked);
  }
  if (kind === 'material' && input.cover !== undefined) {
    changes.cover = input.cover === null ? undefined : await coverOf(access.project_id, input.cover);
  }
  return Object.keys(changes).length ? changes : null;
}

/** Whose record it is to be: a work is money, so only an owner gives it to somebody else; a task or a material anybody may */
async function personOf(access: Access, kind: Row['kind'], id: unknown): Promise<{ id: string; name: string } | Result> {
  const person = (await findTeam(access.project_id)).find((one) => one.id === id);
  if (!person) return BAD;
  return kind !== 'entry' || isOwner(access) || person.id === access.person?.id ? person : FORBIDDEN;
}

/** A new draft of the person who is writing. The page names it itself (`id`), to find it when the answer gets lost on the way */
async function create(access: Access, input: Input): Promise<Result> {
  if (!access.person || typeof input.kind !== 'string' || !Object.hasOwn(BLANK, input.kind)) return BAD;
  if (input.id !== undefined && !isUuid(input.id)) return BAD;
  const kind = input.kind as Row['kind'];
  const changes = await changesOf(access, kind, {}, input);
  if (!changes?.title || (kind === 'entry' && !changes.day)) return BAD;
  const person = input.person === undefined ? access.person : await personOf(access, kind, input.person);
  if (isRefusal(person)) return person;
  const week = kind === 'entry' ? mondayOf(changes.day as string) : null;

  const known = must(
    await db.from('records').select('id, week, person_id, position, title:draft->>title, day:draft->>day').eq('project_id', access.project_id).eq('kind', kind)
      .is('deleted_at', null).order('position', { ascending: false }).limit(1000),
  );
  // An agent whose connection broke sends the same again
  const same = known.find((one) => one.title === changes.title && one.day === (changes.day ?? null) && one.person_id === person.id);
  if (same) throw new Problem(`Такая запись уже есть, её id ${same.id}. Чтобы изменить её, передай этот id в record`);
  const created = await db.from('records').insert({
    ...(input.id !== undefined && { id: input.id }),
    project_id: access.project_id, person_id: person.id, kind, week,
    slug: `${kind}-${crypto.randomUUID()}`, position: (known[0]?.position ?? -1) + 1,
    draft: { ...BLANK[kind], ...changes }, edited_at: new Date().toISOString(), ...authorOf(access),
  }).select('id, updated_at').single();
  // The first attempt has got through after all
  if (created.error?.code === '23505') return CHANGED;
  const { id, updated_at } = must(created);
  return { status: 201, body: { id, stamp: updated_at } };
}

async function save(access: Access, input: Input): Promise<Result> {
  const row = await findOwn(access, input.record);
  if (isRefusal(row)) return row;
  // What an agent is asked about depends on the kind it has named
  if (input.kind !== undefined && input.kind !== row.kind) return NOT_FOUND;
  if (input.stamp !== undefined && input.stamp !== row.updated_at) return CHANGED;
  const marked = input.items !== undefined || input.add !== undefined ? await markedIn(row.id) : undefined;
  const changes = await changesOf(access, row.kind, row.draft, input, marked);
  const person = input.person === undefined ? null : await personOf(access, row.kind, input.person);
  if (person && isRefusal(person)) return person;
  const isGiven = person !== null && person.id !== row.person_id;
  if (!changes && !person) return BAD;
  const week = row.kind === 'entry' && changes?.day ? mondayOf(changes.day as string) : row.week;
  // The week is not part of the draft: the work would move on the client's page before it is shown
  if (week !== row.week && row.live) throw new Problem('Клиент видит эту работу, перенести её в другую неделю нельзя. Сначала её надо скрыть');
  // Neither is the author, and with them the sum changes
  if (isGiven && row.kind === 'entry' && row.live) throw new Problem('Клиент видит эту работу, поменять автора нельзя. Сначала её надо скрыть');
  const stamp = await change(
    access, row.id,
    { draft: { ...row.draft, ...changes }, week, ...(isGiven && { person_id: person.id }), edited_at: new Date().toISOString() },
    { stamp: row.updated_at },
  );
  if (!stamp) return CHANGED;
  // The database writes the history from the text only
  if (isGiven) await log(access, 'save', { record_id: row.id, detail: `${row.kind === 'task' ? 'делает' : 'автор'} ${person.name}` });
  // Of what was written here: by now somebody else may have changed it again
  return { status: 200, body: { ...(await open(access)).body as object, stamp } };
}

/** One-time addresses to upload files to */
async function uploads(access: Access, input: Input): Promise<Result> {
  return { status: 200, body: { files: await uploadsFor(access.project_id, input.files) } };
}

async function publish(access: Access, input: Input): Promise<Result> {
  const { records, stamps } = input;
  if (!Array.isArray(records) || !records.length || records.length > 1000 || !records.every(isUuid)) return BAD;
  // The versions somebody has looked at: nothing else may reach the client
  if (stamps !== undefined && !(Array.isArray(stamps) && stamps.length === records.length && stamps.every((one) => !Number.isNaN(Date.parse(one))))) return BAD;
  const wanted = new Set(records);
  const rows = (await findRecords(access)).filter((row) => wanted.has(row.id));
  if (rows.length !== wanted.size) return NOT_FOUND;
  if (!rows.every((row) => mayChange(access, row))) return FORBIDDEN;
  // By hand it is a choice, an agent may have forgotten to ask
  const untimed = access.via ? rows.filter((row) => row.kind === 'entry' && row.draft.hours === undefined) : [];
  if (untimed.length) throw new Problem(`Не записано время. Спроси у человека, сколько записать: ${untimed.map((row) => `«${row.draft.title}»`).join(', ')}`);
  const { error } = await db.rpc('publish_records', {
    project: access.project_id, ids: records, stamps: stamps ?? null, person: access.person?.id ?? null, via: access.via,
  });
  if (error?.code === 'P0001') return CHANGED;
  if (error) throw error;
  return open(access);
}

async function hide(access: Access, input: Input): Promise<Result> {
  const row = await findOwn(access, input.record);
  if (isRefusal(row)) return row;
  await change(access, row.id, { live: null, published_at: null, client_state: null, state_by: null, state_at: null });
  return open(access);
}

/** Only what the client does not see can be removed; it stays in the history and can be brought back */
async function remove(access: Access, input: Input): Promise<Result> {
  const row = await findOwn(access, input.record);
  if (isRefusal(row)) return row;
  // Somebody may be showing it to the client at this very moment
  const removed = await change(access, row.id, { deleted_at: new Date().toISOString() }, { hidden: true });
  return removed ? open(access) : CHANGED;
}

interface Step {
  id: number;
  action: string;
  via: string | null;
  detail: string | null;
  created_at: string;
  /** the title of the replaced version, null when there was none */
  old_title: string | null;
  was_person: string | null;
  was_week: string | null;
  people: { name: string } | null;
  records: Pick<Row, 'id' | 'kind' | 'person_id' | 'week'> & { title: string | null } | null;
}
const STEP = 'id, action, via, detail, created_at, was_person, was_week, old_title:before->>title, people(name), records(id, kind, person_id, week, title:draft->>title)';
const fits = ({ old_title, was_person, was_week, records }: Step) =>
  old_title !== null && records !== null && records.person_id === was_person && records.week === was_week;
const sinceKept = () => new Date(Date.now() - KEEP_DAYS * DAY_MS).toISOString();

async function history(access: Access): Promise<Result> {
  const steps = must(
    await db.from('journal').select(STEP).eq('project_id', access.project_id).gte('created_at', sinceKept())
      .order('id', { ascending: false }).limit(1000),
  ) as unknown as Step[];
  return {
    status: 200,
    body: {
      steps: steps.map((step) => ({
        id: step.id, action: step.action, via: step.via, detail: step.detail, at: step.created_at,
        person: step.people?.name ?? null,
        title: step.old_title ?? step.records?.title ?? null,
        restorable: fits(step) && mayChange(access, step.records!),
      })),
    },
  };
}

/** Brings back the version that was replaced, as a draft: the client sees it only after `publish` */
async function restore(access: Access, input: Input): Promise<Result> {
  if (typeof input.step !== 'number' || !Number.isSafeInteger(input.step)) return NOT_FOUND;
  const { data, error } = await db.from('journal').select(`${STEP}, before`)
    .eq('project_id', access.project_id).eq('id', input.step).gte('created_at', sinceKept()).maybeSingle();
  if (error) throw error;
  const step = data as unknown as Step & { before: Content | null } | null;
  if (!step?.records || !step.before) return NOT_FOUND;
  if (!mayChange(access, step.records)) return FORBIDDEN;
  if (!fits(step)) return CHANGED;
  await change(access, step.records.id, { draft: step.before, deleted_at: null, edited_at: new Date().toISOString() });
  return open(access);
}

async function closeComment(access: Access, input: Input): Promise<Result> {
  if (!isUuid(input.comment)) return NOT_FOUND;
  const known = must(
    await db.from('record_comments').select('id, record_id, records!inner(project_id)').eq('id', input.comment).eq('records.project_id', access.project_id),
  );
  if (!known.length) return NOT_FOUND;
  must(await db.from('record_comments').update({ done_at: input.done === false ? null : new Date().toISOString() }).eq('id', input.comment).select('id'));
  await log(access, input.done === false ? 'undone' : 'done', { record_id: known[0]!.record_id });
  return open(access);
}

/** The team marks a week as paid too, when the client does not, and takes a mistaken mark back. `shown` is the status on the screen: the client may have paid meanwhile */
async function setPayment(access: Access, input: Input): Promise<Result> {
  if (!isOwner(access)) return FORBIDDEN;
  const { status } = input;
  if (!isDay(input.week) || (status !== 'not_ready' && status !== 'ready' && status !== 'paid')) return BAD;
  const [rows, rates, unfinished, known] = await Promise.all([
    findRecords(access, { week: input.week }),
    findRates(access),
    findUnfinishedWeeks(access),
    db.from('payments').select('*').eq('project_id', access.project_id).eq('week', input.week).maybeSingle(),
  ]);
  if (known.error) throw known.error;
  if (!rows.length) return NOT_FOUND;
  const amount = weekAmount(access, rows, rates);
  if (input.shown !== statusOf(input.week, known.data ?? undefined, unfinished, amount)) return CHANGED;
  // Paid once, with the sum that was on the screen: from now on it stays as it is
  if (status === 'paid' && (input.shown === 'paid' || !amount || input.amount !== amount)) return CHANGED;
  const next = status === 'paid'
    ? { status, amount, paid_by: access.person!.name, paid_at: new Date().toISOString() }
    : { status, amount: null, paid_by: null, paid_at: null };
  const setting = known.data
    ? db.from('payments').update(next).eq('project_id', access.project_id).eq('week', input.week).eq('status', known.data.status)
    : db.from('payments').insert({ ...next, project_id: access.project_id, week: input.week });
  const { data, error } = await setting.select('week');
  if (error?.code === '23505') return CHANGED;
  if (error) throw error;
  if (!data.length) return CHANGED;
  await log(access, 'pay', { detail: `${input.week} ${status}` });
  return open(access);
}

/** Links of the client. A new key is shown once: only its hash is kept */
async function clientLinks(access: Access, input: Input): Promise<Result> {
  if (!isOwner(access)) return FORBIDDEN;
  let key: string | undefined;
  if (input.create === true) {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    key = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace('=', '');
    must(await db.from('project_links').insert({ project_id: access.project_id, key_hash: await hashOf(key) }).select('id'));
    await log(access, 'link');
  }
  const own = () => db.from('project_links');
  if (isUuid(input.disable)) {
    const disabled = must(
      await own().update({ disabled_at: new Date().toISOString() })
        .eq('project_id', access.project_id).eq('id', input.disable).eq('manage', false).eq('preview', false).is('disabled_at', null).select('id'),
    );
    if (disabled.length) await log(access, 'unlink');
  }
  const links = must(
    await own().select('id, week, created_at')
      .eq('project_id', access.project_id).eq('manage', false).eq('preview', false).is('disabled_at', null).order('created_at'),
  );
  return { status: 200, body: { links, ...(key && { key }) } };
}

// ---------- the project itself ----------

const MAX_RATE = 10_000;
const MAX_CREW = 20;
export const MAX_CONTEXT = 4000;
/** The first rate counts for all works, also for those done before the project was started here */
const FIRST_DAY = '2000-01-01';
const lineOf = (value: unknown, limit: number) => (typeof value === 'string' ? cleanText(value.replace(/\s+/g, ' '), limit) : null);
const isUnique = (list: string[]) => new Set(list).size === list.length;

interface Mate {
  id: string;
  /** per hour, only when it is to change */
  rate?: number;
  /** from which day; without it from today */
  since?: string;
}
interface Settings {
  name?: string;
  client?: string;
  /** notes for the agents: where the files are, what is important to know */
  context?: string;
  /** who joins or gets another rate */
  crew: Mate[];
  /** who leaves */
  gone: string[];
}
/** Null when something does not fit */
function settingsFrom({ name, client, context, crew = [], gone = [] }: Input): Settings | null {
  const words = {
    ...(name !== undefined && { name: lineOf(name, 80) }), ...(client !== undefined && { client: lineOf(client, 60) }),
    // They can be emptied
    ...(context !== undefined && { context: typeof context === 'string' && !context.trim() ? '' : cleanText(context, MAX_CONTEXT) }),
  };
  if (Object.values(words).includes(null)) return null;
  if (!Array.isArray(crew) || !Array.isArray(gone) || crew.length + gone.length > MAX_CREW || !gone.every(isUuid)) return null;
  // Somebody is already in tomorrow
  const latest = new Date(Date.now() + DAY_MS).toISOString().slice(0, 10);
  const mates = crew.map((one): Mate | null => {
    const { id, rate, since } = Object(one) as Input;
    if (!isUuid(id) || (since !== undefined && !(isDay(since) && since >= FIRST_DAY && since <= latest))) return null;
    if (rate !== undefined && !(typeof rate === 'number' && rate >= 0 && rate <= MAX_RATE)) return null;
    return { id, ...(rate !== undefined && { rate: Math.round(rate * 100) / 100 }), ...(since !== undefined && { since }) };
  }).filter((one) => one !== null);
  if (mates.length !== crew.length || !isUnique([...mates.map(({ id }) => id), ...gone])) return null;
  return { ...words, crew: mates, gone } as Settings;
}

const LATIN: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r',
  с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'c', ч: 'ch', ш: 'sh', щ: 'sch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
};
/** The name of the project in the address; it stays when the project is renamed, so links and agents keep working */
const slugOf = (name: string) =>
  name.toLowerCase().normalize('NFC').replace(/[а-яё]/g, (letter) => LATIN[letter]!).normalize('NFD').replace(/\p{M}/gu, '')
    .replace(/[^a-z0-9]+/g, '-').slice(0, 34).replace(/^-|-$/g, '');

const dayWords = (day: string) => new Date(day).toLocaleDateString('ru', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

interface Known {
  id: string;
  slug: string;
  name: string;
}
const membershipsOf = async (person: { id: string }) =>
  (must(await db.from('members').select('projects!inner(id, slug, name)').eq('person_id', person.id)) as unknown as { projects: Known }[])
    .map(({ projects }) => projects);

/** Two projects with one name cannot be told apart in the list */
function refuseSameName(known: Known[], id: string, name: string | undefined) {
  const same = known.find((one) => one.id !== id && one.name.toLowerCase() === name?.toLowerCase());
  if (same) throw new Problem(`У вас уже есть проект «${same.name}». Назовите этот иначе`);
}

/** What is new in the settings and how the history tells about it. `team` and `rates`: as it is now, `mates`: who may join */
function compare(person: { id: string }, wanted: Settings, team: Person[], rates: Rate[], mates: Pick<Person, 'id' | 'name'>[]) {
  const today = new Date().toISOString().slice(0, 10);
  const notes: string[] = [];
  const crew: (Mate & { joins: boolean })[] = [];
  for (const { id, rate, since = today } of wanted.crew) {
    const member = team.find((one) => one.id === id);
    const mate = member ?? mates.find((one) => one.id === id);
    if (!mate) return null;
    if (!member) notes.push(`${mate.name} теперь в проекте`);
    const own = rates.filter((one) => one.person_id === id);
    // A repeated request finds everything as it asks
    const isSame = Number(rateOn(own, id, since)?.amount) === rate && !own.some((one) => one.from_day > since);
    const isNew = rate !== undefined && !isSame;
    if (isNew) notes.push(`${mate.name}: ${String(rate).replace('.', ',')} $ в час${own.length ? ` с ${dayWords(since)}` : ''}`);
    if (isNew || !member) crew.push({ id, joins: !member, ...(isNew && { rate, since: own.length ? since : FIRST_DAY }) });
  }
  const gone = team.filter(({ id }) => wanted.gone.includes(id));
  if (gone.some(({ id }) => id === person.id)) throw new Problem('Себя из проекта убрать нельзя');
  notes.push(...gone.map(({ name }) => `${name} больше не в проекте`));
  return { crew, gone, notes };
}

/** The name, the client, who works here and for how much. The client sees the names at once: they are not a part of any draft */
async function settings(access: Access, input: Input): Promise<Result> {
  if (!isOwner(access)) return FORBIDDEN;
  const wanted = settingsFrom(input);
  if (!wanted) return BAD;
  const person = access.person!;
  // A link opens this project only: it must not tell about the others of the same person
  const isByLink = access.link !== null;
  const [team, rates, known, mates] = await Promise.all([
    findTeam(access.project_id), findRates(access), isByLink ? [] : membershipsOf(person), isByLink ? [] : matesOf(person),
  ]);
  const { name: old_name, client: old_client, context: old_context } = access.projects;
  const name = wanted.name === old_name ? undefined : wanted.name;
  const client = wanted.client === old_client ? undefined : wanted.client;
  const context = wanted.context === old_context ? undefined : wanted.context;
  // Written over a text that is no longer there: somebody has changed the notes meanwhile, and the history does not keep them
  if (context !== undefined && input.context_was !== undefined && input.context_was !== old_context) return CHANGED;
  refuseSameName(known, access.project_id, name);
  // A day is chosen for another rate of a member; if they are not here any more, the page is out of date
  if (wanted.crew.some(({ id, since }) => since && !team.some((one) => one.id === id))) return CHANGED;
  const changes = compare(person, wanted, team, rates, mates);
  if (!changes) return BAD;
  const notes = [
    ...(name ? [`название было «${old_name}», стало «${name}»`] : []),
    ...(client ? [`клиент был «${old_client ?? ''}», стал «${client}»`] : []),
    ...(context === undefined ? [] : ['изменены заметки для агентов']),
    ...changes.notes,
  ];
  if (notes.length) {
    const { error } = await db.rpc('set_project', {
      project: access.project_id, person: person.id, new_slug: null, new_name: name ?? null, new_client: client ?? null,
      crew: changes.crew, gone: changes.gone.map(({ id }) => id), notes, new_context: context ?? null, via: access.via,
    });
    if (error?.code === '42501') return FORBIDDEN;
    if (error?.code === '23503' && error.message.includes('"rates"')) return CHANGED;
    // Works, tasks and materials point to their author, also those that were removed
    if (error?.code === '23503') throw new Problem(`Убрать нельзя, в проекте есть записи: ${changes.gone.map((one) => one.name).join(', ')}`);
    if (error) throw error;
  }
  return open({ ...access, projects: { name: name ?? old_name, client: client ?? old_client, context: context ?? old_context } });
}

/**
 * A new project of the person who starts it. Who asks for it names it (`id`), so a repeated request makes no second one.
 * The address always has an ending: without it a taken name would tell about a project of somebody else.
 * `isTrial`: only says whether it can be started, an agent asks its person after that
 */
export const startProject = (person: { id: string; name: string }, input: Input, { via = null as string | null, isTrial = false } = {}) => explained(async () => {
  const wanted = settingsFrom(input);
  if (!isUuid(input.id) || !wanted?.name || !wanted.client || wanted.gone.length) return BAD;
  const known = await membershipsOf(person);
  const mine = known.find((one) => one.id === input.id);
  // The very same request is repeated until there is an answer
  if (mine) return { status: 201, body: { slug: mine.slug } };
  refuseSameName(known, input.id, wanted.name);
  const changes = compare(person, wanted, [{ ...person, role: 'owner' }], [], await matesOf(person));
  if (!changes) return BAD;
  if (isTrial) return { status: 200, body: {} };
  const slug = `${slugOf(wanted.name) || 'project'}-${crypto.randomUUID().slice(0, 5)}`;
  const { error } = await db.rpc('set_project', {
    project: input.id, person: person.id, new_slug: slug, new_name: wanted.name, new_client: wanted.client,
    crew: changes.crew, gone: [], notes: ['создан', ...changes.notes], new_context: wanted.context ?? null, via,
  });
  // The first attempt is still on its way, or somebody has this address already: one more press puts it right
  if (error?.code === '23505') return CHANGED;
  if (error) throw error;
  return { status: 201, body: { slug } };
});

const TEAM_ACTIONS: Record<string, (access: Access, input: Input) => Promise<Result>> = {
  create, save, uploads, publish, hide, remove, history, restore, done: closeComment, pay: setPayment, links: clientLinks, settings,
};

/** What a person can put right is said in words */
async function explained(run: () => Promise<Result>): Promise<Result> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Problem) return { status: 400, body: { problem: error.message } };
    throw error;
  }
}

export async function handle(access: Access, input: Input): Promise<Result> {
  if (typeof input.action === 'string' && Object.hasOwn(TEAM_ACTIONS, input.action)) {
    if (!access.manage) return NOT_FOUND;
    const run = TEAM_ACTIONS[input.action]!;
    return explained(() => run(access, input));
  }
  switch (input.action) {
    case 'open':
      // The team looks at the page as the client will see it once the drafts are published
      return open(access.manage && input.as === 'client' ? { ...access, manage: false, preview: true } : access);
    case 'files':
      return isDay(input.week)
        ? { status: 200, body: { files: await signFiles(access, await findRecords(access, { week: input.week })) } }
        : { status: 200, body: { files: await signFiles(access, (await findRecords(access)).filter((row) => !row.week)) } };
    case 'comment':
      return access.preview ? FORBIDDEN : addComment(access, input);
    case 'accept':
      return seesDrafts(access) ? FORBIDDEN : accept(access, input);
    case 'paid':
      return seesDrafts(access) ? FORBIDDEN : markPaid(access, input);
    default:
      return NOT_FOUND;
  }
}
