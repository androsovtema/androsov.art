// The only door to project pages. The page sends the key from its link; a wrong, missing, expired
// or disabled key always gets the same empty 404. Clients get published content, never drafts.
// The team's own link (`manage`) sees drafts and publishes, but never accepts or pays for the client.
import { createClient } from 'npm:@supabase/supabase-js@2.89.0';

const db = createClient(
  Deno.env.get('SUPABASE_URL')!,
  JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS')!).default,
  { auth: { persistSession: false, autoRefreshToken: false } },
);

const FILE_SECONDS = 60 * 60;
const COMMENTS_PER_MINUTE = 10;
const COMMENTS_PER_RECORD = 300;
const MAX_REQUEST = 16_000;
const DAY_MS = 24 * 60 * 60 * 1000;

interface Picture {
  file: string;
  thumb: string;
  original?: string;
}
interface Item {
  type: 'image' | 'file' | 'link';
  id?: string;
  picture?: Picture;
  before?: Picture;
  file?: string;
}
interface Content {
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
  members: { people: { name: string } };
}
interface Link {
  id: string;
  project_id: string;
  week: string | null;
  preview: boolean;
  manage: boolean;
  projects: { name: string; client: string | null };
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
type Input = Record<string, unknown>;
type Result = { status: number; body?: unknown };

const NOT_FOUND: Result = { status: 404, body: {} };
const BAD: Result = { status: 400, body: {} };
const READ_ONLY: Result = { status: 403, body: {} };
const CHANGED: Result = { status: 409, body: {} };

const allowedOrigin = (origin: string) =>
  origin === 'https://androsov.art' || /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin);

function reply(origin: string | null, { status, body }: Result) {
  const headers: Record<string, string> = { 'Cache-Control': 'no-store', Vary: 'Origin' };
  if (origin && allowedOrigin(origin)) headers['Access-Control-Allow-Origin'] = origin;
  return body === undefined ? new Response(null, { status, headers }) : Response.json(body, { status, headers });
}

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

async function findLink(key: unknown): Promise<Link | null> {
  if (typeof key !== 'string' || !/^[\w-]{43}$/.test(key)) return null;
  const { data, error } = await db
    .from('project_links')
    .select('id, project_id, week, preview, manage, projects(name, client)')
    .eq('key_hash', await hashOf(key))
    .is('disabled_at', null)
    .or(`expires_at.is.null,expires_at.gt.${new Date().toISOString()}`)
    .maybeSingle();
  if (error) throw error;
  return data as unknown as Link | null;
}

const seesDrafts = (link: Link) => link.preview || link.manage;

/** Records this link may see. Everything else in this file goes through here */
async function findRecords(link: Link, filter: { id?: string; week?: string } = {}) {
  let query = db
    .from('records')
    .select('id, kind, week, person_id, draft, live, client_state, state_by, state_at, published_at, members!inner(people!inner(name))')
    .eq('project_id', link.project_id)
    .is('deleted_at', null)
    .order('week', { ascending: false, nullsFirst: true })
    .order('position')
    .order('created_at')
    .limit(1000);
  if (!seesDrafts(link)) query = query.not('live', 'is', null);
  if (link.week) query = query.eq('kind', 'entry').eq('week', link.week);
  if (filter.id) query = query.eq('id', filter.id);
  if (filter.week) query = query.eq('week', filter.week);
  return must(await query) as unknown as Row[];
}

const contentOf = (link: Link, row: Row): Content => (seesDrafts(link) ? row.draft : row.live!);

async function signFiles(link: Link, rows: Row[]) {
  const files = [
    ...new Set(
      rows.flatMap((row) => {
        const { items = [], cover } = contentOf(link, row);
        const pictures = items.flatMap((item) => [item.picture, item.before]);
        return [
          cover?.file,
          ...items.map((item) => item.file),
          ...pictures.flatMap((picture) => [picture?.file, picture?.thumb, picture?.original]),
        ].filter((file) => file !== undefined);
      }),
    ),
  ];
  if (!files.length) return {};
  const signed = must(
    await db.storage.from('projects').createSignedUrls(files.map((file) => `${link.project_id}/${file}`), FILE_SECONDS),
  );
  return Object.fromEntries(signed.map((entry, index) => [files[index], entry.signedUrl]));
}

/** Money for a week, or null while some rate is not set */
function weekAmount(link: Link, rows: Row[], rates: Rate[]) {
  let cents = 0;
  for (const row of rows) {
    const { hours = 0, day } = contentOf(link, row);
    if (!hours) continue;
    // Work without an exact day counts by the first day of its week
    const rate = rates
      .filter((one) => one.person_id === row.person_id && one.from_day <= (day ?? row.week!))
      .reduce<Rate | null>((latest, one) => (latest && latest.from_day > one.from_day ? latest : one), null);
    if (!rate) return null;
    cents += Math.round(hours * Number(rate.amount) * 100);
  }
  return cents / 100;
}

const findRates = async (link: Link) =>
  must(await db.from('rates').select('person_id, from_day, amount').eq('project_id', link.project_id)) as Rate[];

/** Weeks where some work is still a draft: their sum is not final */
async function findUnfinishedWeeks(link: Link) {
  const rows = must(
    await db.from('records').select('week').eq('project_id', link.project_id).eq('kind', 'entry')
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

const COMMENT_FIELDS = 'id, record_id, item, x, y, author, body, created_at, done_at';
const COMMENT_ROW = `${COMMENT_FIELDS}, project_links!inner(manage)`;
// deno-lint-ignore no-explicit-any
const commentOf = ({ project_links, records: _, ...comment }: any) => ({ ...comment, team: project_links.manage });

/** The time spent is shown to the team only; the client gets how the week was divided */
function forReader(link: Link, row: Row, weekHours: number) {
  const { hours = 0, note, ...rest } = contentOf(link, row);
  // The note of a material is its caption, the note of a work is about its time
  if (row.kind !== 'entry') return { ...rest, note };
  return {
    ...rest,
    share: weekHours ? Math.round((hours / weekHours) * 1000) / 1000 : 0,
    ...(link.manage && { hours, note }),
  };
}

async function open(link: Link): Promise<Result> {
  const withMoney = !link.week;
  const [rows, rates, payments, unfinished, team] = await Promise.all([
    findRecords(link),
    withMoney ? findRates(link) : [],
    withMoney
      ? db.from('payments').select('week, status, amount, paid_by, paid_at').eq('project_id', link.project_id)
        .then((answer) => must(answer) as Payment[])
      : [],
    findUnfinishedWeeks(link),
    findTeam(link),
  ]);
  const weeks = [...new Set(rows.flatMap((row) => row.week ?? []))];
  const isFirstScreen = (row: Row) => row.kind === 'material' || row.week === weeks[0];

  const [comments, files] = await Promise.all([
    rows.length
      ? db
        .from('record_comments')
        .select(`${COMMENT_ROW}, records!inner(project_id)`)
        .eq('records.project_id', link.project_id)
        // The database gives 1000 rows at most: the newest matter more
        .order('created_at', { ascending: false })
        .limit(1000)
        .then(must)
      : [],
    signFiles(link, rows.filter(isFirstScreen)),
  ]);
  const visible = new Set(rows.map((row) => row.id));
  const hoursIn = (week: string | null) =>
    rows.reduce((sum, row) => sum + (row.week === week ? contentOf(link, row).hours ?? 0 : 0), 0);
  const weekHours = new Map(weeks.map((week) => [week, hoursIn(week)]));

  return {
    status: 200,
    body: {
      project: link.projects.name,
      client: clientOf(link),
      team: team.map(({ name }) => name),
      preview: link.preview,
      manage: link.manage,
      weeks: weeks.map((week) => {
        if (!withMoney) return { from: week, payment: null };
        const payment = payments.find((one) => one.week === week);
        const earned = weekAmount(link, rows.filter((row) => row.week === week), rates);
        const status = statusOf(week, payment, unfinished, earned);
        // The client meets a sum only where there is something to pay
        const showsMoney = link.manage || status === 'ready';
        const amount = status === 'paid' ? Number(payment!.amount) : earned;
        return {
          from: week,
          payment: {
            status,
            amount: showsMoney ? amount : null,
            hours: link.manage ? Math.round(weekHours.get(week)! * 100) / 100 : null,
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
        content: forReader(link, row, weekHours.get(row.week ?? '') ?? 0),
        state: row.client_state,
        state_by: row.state_by,
        state_at: row.state_at,
        version: row.published_at,
        ...(seesDrafts(link) && {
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

const clientOf = (link: Link) => link.projects.client ?? 'Клиент';

/** The owner goes first */
async function findTeam(link: Link) {
  const rows = must(
    await db.from('members').select('role, people!inner(name)').eq('project_id', link.project_id).order('role', { ascending: false }),
  ) as unknown as { people: { name: string } }[];
  return rows.map((row) => row.people);
}

/** The name is optional: whoever holds the link speaks for the client or for the team */
async function signatureOf(link: Link, input: Input) {
  if (link.manage) return (await findTeam(link))[0]!.name;
  return cleanText(input.author, 60) ?? clientOf(link);
}

const stateColumns = ({ state, ...rest }: { state: string | null; state_by: string | null; state_at: string | null }) => ({
  client_state: state,
  ...rest,
});

async function addComment(link: Link, input: Input): Promise<Result> {
  if (!isUuid(input.record)) return NOT_FOUND;
  const [row] = await findRecords(link, { id: input.record });
  if (!row) return NOT_FOUND;

  const author = await signatureOf(link, input);
  const body = cleanText(input.body, 2000);
  if (!body) return BAD;

  const place: { item: string | null; x: number | null; y: number | null } = { item: null, x: null, y: null };
  if (input.item != null) {
    const known = contentOf(link, row).items?.some((item) => item.type === 'image' && item.id === input.item);
    if (!known || !isPercent(input.x) || !isPercent(input.y)) return BAD;
    Object.assign(place, { item: input.item, x: input.x, y: input.y });
  }

  const minuteAgo = new Date(Date.now() - 60_000).toISOString();
  const count = { count: 'exact', head: true } as const;
  const [recent, total] = await Promise.all([
    db.from('record_comments').select('id', count).eq('link_id', link.id).gte('created_at', minuteAgo),
    db.from('record_comments').select('id', count).eq('record_id', row.id),
  ]);
  if (recent.error || total.error) throw recent.error ?? total.error;
  if (recent.count! >= COMMENTS_PER_MINUTE || total.count! >= COMMENTS_PER_RECORD) return { status: 429, body: {} };

  // The state goes first: if the comment then fails, sending again repeats nothing
  let state = { state: row.client_state, state_by: row.state_by, state_at: row.state_at };
  if (input.changes === true && row.kind === 'entry' && !link.manage) {
    state = { state: 'changes', state_by: author, state_at: new Date().toISOString() };
    must(await db.from('records').update(stateColumns(state)).eq('id', row.id).select('id'));
  }
  const comment = must(
    await db
      .from('record_comments')
      // What the team writes asks nothing of the team, so it is never an open comment
      .insert({ record_id: row.id, link_id: link.id, author, body, ...place, ...(link.manage && { done_at: new Date().toISOString() }) })
      .select(COMMENT_ROW)
      .single(),
  );
  // The database takes an acceptance back when a comment arrives
  if (state.state === 'accepted' && !link.manage) state.state = 'changes';
  return { status: 201, body: { comment: commentOf(comment), ...state } };
}

async function accept(link: Link, input: Input): Promise<Result> {
  if (!isUuid(input.record)) return NOT_FOUND;
  const [row] = await findRecords(link, { id: input.record });
  if (!row || row.kind !== 'entry') return NOT_FOUND;
  if (typeof input.version !== 'string') return BAD;
  const author = await signatureOf(link, input);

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

async function markPaid(link: Link, input: Input): Promise<Result> {
  if (link.week || !isDay(input.week)) return NOT_FOUND;
  const [author, rows, rates, unfinished, known] = await Promise.all([
    signatureOf(link, input),
    findRecords(link, { week: input.week }),
    findRates(link),
    findUnfinishedWeeks(link),
    db.from('payments').select('*').eq('project_id', link.project_id).eq('week', input.week).maybeSingle(),
  ]);
  if (known.error) throw known.error;
  const amount = weekAmount(link, rows, rates);
  if (!rows.length || amount === null || statusOf(input.week, known.data ?? undefined, unfinished, amount) !== 'ready') return CHANGED;
  // The client confirms the sum on the screen; if it has changed meanwhile, the page must reload
  if (input.amount !== amount) return CHANGED;

  const paid = { status: 'paid', amount, paid_by: author, paid_at: new Date().toISOString() };
  const change = known.data
    ? db.from('payments').update(paid).eq('project_id', link.project_id).eq('week', input.week).eq('status', 'ready')
    : db.from('payments').insert({ ...paid, project_id: link.project_id, week: input.week });
  const { data, error } = await change.select('status, amount, paid_by, paid_at');
  // Two people pressed at the same moment: the first one is written down
  if (error?.code === '23505') return CHANGED;
  if (error) throw error;
  return data.length ? { status: 200, body: { payment: { ...data[0], amount: null, hours: null } } } : CHANGED;
}

// ---------- the team's own actions ----------

const TASK_STATUSES = ['doing', 'next', 'waiting', 'paused', 'done'];
/** What may be edited on the page and how long it may be; files and days are changed by the script */
const EDITABLE: Record<Row['kind'], Record<string, number>> = {
  entry: { title: 200, text: 3000, area: 60 },
  material: { title: 100, note: 200 },
  task: { title: 200, text: 1000, need: 300, due: 100 },
};

async function save(link: Link, input: Input): Promise<Result> {
  if (!isUuid(input.record)) return NOT_FOUND;
  const [row] = await findRecords(link, { id: input.record });
  if (!row) return NOT_FOUND;
  const change: Record<string, unknown> = {};
  const fields = Object(input.fields) as Input;
  for (const [name, limit] of Object.entries(EDITABLE[row.kind])) {
    if (!(name in fields)) continue;
    const value = fields[name] === '' ? '' : cleanText(fields[name], limit);
    if (value === null || (name === 'title' && !value)) return BAD;
    change[name] = value;
  }
  if ('hours' in fields && row.kind === 'entry') {
    const { hours } = fields;
    if (typeof hours !== 'number' || !(hours >= 0 && hours <= 100)) return BAD;
    change.hours = Math.round(hours * 100) / 100;
  }
  if ('status' in fields && row.kind === 'task') {
    if (!TASK_STATUSES.includes(fields.status as string)) return BAD;
    change.status = fields.status;
  }
  if (!Object.keys(change).length) return BAD;
  const now = new Date().toISOString();
  must(await db.from('records').update({ draft: { ...row.draft, ...change }, edited_at: now, updated_at: now }).eq('id', row.id).select('id'));
  return open(link);
}

async function publish(link: Link, input: Input): Promise<Result> {
  const { records } = input;
  if (!Array.isArray(records) || !records.length || records.length > 1000 || !records.every(isUuid)) return BAD;
  must(await db.rpc('publish_records', { project: link.project_id, ids: records }));
  return open(link);
}

async function hide(link: Link, input: Input): Promise<Result> {
  if (!isUuid(input.record)) return NOT_FOUND;
  must(
    await db
      .from('records')
      .update({ live: null, published_at: null, client_state: null, state_by: null, state_at: null })
      .eq('project_id', link.project_id)
      .eq('id', input.record)
      .select('id'),
  );
  return open(link);
}

async function closeComment(link: Link, input: Input): Promise<Result> {
  if (!isUuid(input.comment)) return NOT_FOUND;
  const known = must(
    await db.from('record_comments').select('id, records!inner(project_id)').eq('id', input.comment).eq('records.project_id', link.project_id),
  );
  if (!known.length) return NOT_FOUND;
  must(await db.from('record_comments').update({ done_at: input.done === false ? null : new Date().toISOString() }).eq('id', input.comment).select('id'));
  return open(link);
}

/** Also takes back a mistaken "paid". `shown` is the status on the screen: the client may have paid meanwhile */
async function setPayment(link: Link, input: Input): Promise<Result> {
  if (!isDay(input.week) || (input.status !== 'ready' && input.status !== 'not_ready')) return BAD;
  const [rows, rates, unfinished, known] = await Promise.all([
    findRecords(link, { week: input.week }),
    findRates(link),
    findUnfinishedWeeks(link),
    db.from('payments').select('*').eq('project_id', link.project_id).eq('week', input.week).maybeSingle(),
  ]);
  if (known.error) throw known.error;
  if (!rows.length) return NOT_FOUND;
  if (input.shown !== statusOf(input.week, known.data ?? undefined, unfinished, weekAmount(link, rows, rates))) return CHANGED;
  const next = { status: input.status, amount: null, paid_by: null, paid_at: null };
  const change = known.data
    ? db.from('payments').update(next).eq('project_id', link.project_id).eq('week', input.week).eq('status', known.data.status)
    : db.from('payments').insert({ ...next, project_id: link.project_id, week: input.week });
  const { data, error } = await change.select('week');
  if (error?.code === '23505') return CHANGED;
  if (error) throw error;
  return data.length ? open(link) : CHANGED;
}

/** Links of the client. A new key is shown once: only its hash is kept */
async function clientLinks(link: Link, input: Input): Promise<Result> {
  let key: string | undefined;
  if (input.create === true) {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    key = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace('=', '');
    must(await db.from('project_links').insert({ project_id: link.project_id, key_hash: await hashOf(key) }).select('id'));
  }
  const own = () => db.from('project_links');
  if (isUuid(input.disable)) {
    must(
      await own().update({ disabled_at: new Date().toISOString() })
        .eq('project_id', link.project_id).eq('id', input.disable).eq('manage', false).eq('preview', false).select('id'),
    );
  }
  const links = must(
    await own().select('id, week, created_at')
      .eq('project_id', link.project_id).eq('manage', false).eq('preview', false).is('disabled_at', null).order('created_at'),
  );
  return { status: 200, body: { links, ...(key && { key }) } };
}

const TEAM_ACTIONS: Record<string, (link: Link, input: Input) => Promise<Result>> = {
  save, publish, hide, done: closeComment, pay: setPayment, links: clientLinks,
};

async function handle(link: Link, input: Input): Promise<Result> {
  if (typeof input.action === 'string' && Object.hasOwn(TEAM_ACTIONS, input.action)) {
    return link.manage ? TEAM_ACTIONS[input.action]!(link, input) : NOT_FOUND;
  }
  switch (input.action) {
    case 'open':
      // The team looks at the page as the client will see it once the drafts are published
      return open(link.manage && input.as === 'client' ? { ...link, manage: false, preview: true } : link);
    case 'files':
      return isDay(input.week)
        ? { status: 200, body: { files: await signFiles(link, await findRecords(link, { week: input.week })) } }
        : { status: 200, body: { files: await signFiles(link, (await findRecords(link)).filter((row) => !row.week)) } };
    case 'comment':
      return link.preview ? READ_ONLY : addComment(link, input);
    case 'accept':
      return seesDrafts(link) ? READ_ONLY : accept(link, input);
    case 'paid':
      return seesDrafts(link) ? READ_ONLY : markPaid(link, input);
    default:
      return NOT_FOUND;
  }
}

Deno.serve(async (request) => {
  const origin = request.headers.get('Origin');
  if (origin && !allowedOrigin(origin)) return reply(origin, { status: 403 });

  try {
    // Called on a schedule so the free project is not paused: touches the database, tells nothing
    if (request.method === 'GET') {
      const { error } = await db.from('projects').select('id').limit(1);
      if (error) throw error;
      return reply(origin, { status: 204 });
    }
    // The page sends text/plain, so browsers do not ask for permission with an extra request first
    if (request.method !== 'POST') return reply(origin, { status: 405 });
    if (Number(request.headers.get('Content-Length') ?? 0) > MAX_REQUEST) return reply(origin, { status: 413 });
    const raw = await request.text();
    if (raw.length > MAX_REQUEST) return reply(origin, { status: 413 });

    let input: Input;
    try {
      input = Object(JSON.parse(raw));
    } catch {
      return reply(origin, NOT_FOUND);
    }
    const link = await findLink(input.key);
    return reply(origin, link ? await handle(link, input) : NOT_FOUND);
  } catch (error) {
    console.error(error);
    return reply(origin, { status: 500, body: {} });
  }
});
