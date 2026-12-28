// The only door to project pages. The page sends the key from its link; a wrong, missing, expired
// or disabled key always gets the same empty 404. Clients get published content, never drafts.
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
  projects: { name: string };
}
interface Rate {
  person_id: string;
  from_day: string;
  amount: number;
}
type Input = Record<string, unknown>;
type Result = { status: number; body?: unknown };

const NOT_FOUND: Result = { status: 404, body: {} };
const READ_ONLY: Result = { status: 403, body: {} };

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
const isDay = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
const isPercent = (value: unknown): value is number => typeof value === 'number' && value >= 0 && value <= 100;

function cleanText(value: unknown, limit: number) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').trim();
  return text && text.length <= limit ? text : null;
}

async function findLink(key: unknown): Promise<Link | null> {
  if (typeof key !== 'string' || !/^[\w-]{43}$/.test(key)) return null;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const { data, error } = await db
    .from('project_links')
    .select('id, project_id, week, preview, projects(name)')
    .eq('key_hash', hash)
    .is('disabled_at', null)
    .or(`expires_at.is.null,expires_at.gt.${new Date().toISOString()}`)
    .maybeSingle();
  if (error) throw error;
  return data as unknown as Link | null;
}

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
  if (!link.preview) query = query.not('live', 'is', null);
  if (link.week) query = query.eq('kind', 'entry').eq('week', link.week);
  if (filter.id) query = query.eq('id', filter.id);
  if (filter.week) query = query.eq('week', filter.week);
  return must(await query) as unknown as Row[];
}

const contentOf = (link: Link, row: Row): Content => (link.preview ? row.draft : row.live!);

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

const COMMENT_FIELDS = 'id, record_id, item, x, y, author, body, created_at, done_at';

async function open(link: Link): Promise<Result> {
  const withMoney = !link.week;
  const [rows, rates, payments] = await Promise.all([
    findRecords(link),
    withMoney ? findRates(link) : [],
    withMoney
      ? db.from('payments').select('week, status, amount, paid_by, paid_at').eq('project_id', link.project_id).then(must)
      : [],
  ]);
  const weeks = [...new Set(rows.flatMap((row) => row.week ?? []))];
  const isFirstScreen = (row: Row) => row.kind === 'material' || row.week === weeks[0];

  const [comments, files] = await Promise.all([
    rows.length
      ? db
        .from('record_comments')
        .select(`${COMMENT_FIELDS}, records!inner(project_id)`)
        .eq('records.project_id', link.project_id)
        // The database gives 1000 rows at most: the newest matter more
        .order('created_at', { ascending: false })
        .limit(1000)
        .then(must)
      : [],
    signFiles(link, rows.filter(isFirstScreen)),
  ]);
  const visible = new Set(rows.map((row) => row.id));

  return {
    status: 200,
    body: {
      project: link.projects.name,
      preview: link.preview,
      weeks: weeks.map((week) => {
        const payment = payments.find((one) => one.week === week);
        return {
          from: week,
          payment: withMoney
            ? {
              status: payment?.status ?? 'not_ready',
              amount: payment?.status === 'paid'
                ? Number(payment.amount)
                : weekAmount(link, rows.filter((row) => row.week === week), rates),
              paid_by: payment?.paid_by ?? null,
              paid_at: payment?.paid_at ?? null,
            }
            : null,
        };
      }),
      records: rows.map((row) => ({
        id: row.id,
        kind: row.kind,
        week: row.week,
        person: row.members.people.name,
        content: contentOf(link, row),
        state: row.client_state,
        state_by: row.state_by,
        state_at: row.state_at,
        version: row.published_at,
        ...(link.preview && {
          draft: !row.live ? 'new' : JSON.stringify(row.live) === JSON.stringify(row.draft) ? null : 'changed',
        }),
      })),
      comments: comments
        .filter((comment) => visible.has(comment.record_id))
        .reverse()
        .map(({ records: _, ...comment }) => comment),
      files,
    },
  };
}

const stateColumns = ({ state, ...rest }: { state: string | null; state_by: string | null; state_at: string | null }) => ({
  client_state: state,
  ...rest,
});

async function addComment(link: Link, input: Input): Promise<Result> {
  if (!isUuid(input.record)) return NOT_FOUND;
  const [row] = await findRecords(link, { id: input.record });
  if (!row || row.kind === 'task') return NOT_FOUND;

  const author = cleanText(input.author, 60);
  const body = cleanText(input.body, 2000);
  if (!author || !body) return { status: 400, body: {} };

  const place: { item: string | null; x: number | null; y: number | null } = { item: null, x: null, y: null };
  if (input.item != null) {
    const known = contentOf(link, row).items?.some((item) => item.type === 'image' && item.id === input.item);
    if (!known || !isPercent(input.x) || !isPercent(input.y)) return { status: 400, body: {} };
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
  if (input.changes === true && row.kind === 'entry') {
    state = { state: 'changes', state_by: author, state_at: new Date().toISOString() };
    must(await db.from('records').update(stateColumns(state)).eq('id', row.id).select('id'));
  }
  const comment = must(
    await db
      .from('record_comments')
      .insert({ record_id: row.id, link_id: link.id, author, body, ...place })
      .select(COMMENT_FIELDS)
      .single(),
  );
  // The database takes an acceptance back when a comment arrives
  if (state.state === 'accepted') state.state = 'changes';
  return { status: 201, body: { comment, ...state } };
}

async function accept(link: Link, input: Input): Promise<Result> {
  if (!isUuid(input.record)) return NOT_FOUND;
  const [row] = await findRecords(link, { id: input.record });
  if (!row || row.kind !== 'entry') return NOT_FOUND;
  const author = cleanText(input.author, 60);
  if (!author || typeof input.version !== 'string') return { status: 400, body: {} };

  // Only the version on the client's screen can be accepted
  if (input.version !== row.published_at) return { status: 409, body: {} };
  const change = { state: 'accepted', state_by: author, state_at: new Date().toISOString() };
  const { data, error } = await db
    .from('records')
    .update(stateColumns(change))
    .eq('id', row.id)
    .eq('published_at', input.version)
    .select('id');
  if (error?.code === 'P0001') return { status: 409, body: {} };
  if (error) throw error;
  return data.length ? { status: 200, body: change } : { status: 409, body: {} };
}

async function markPaid(link: Link, input: Input): Promise<Result> {
  if (link.week || !isDay(input.week)) return NOT_FOUND;
  const author = cleanText(input.author, 60);
  if (!author) return { status: 400, body: {} };
  const [rows, rates] = await Promise.all([findRecords(link, { week: input.week }), findRates(link)]);
  const amount = weekAmount(link, rows, rates);
  if (!rows.length || amount === null) return { status: 409, body: {} };
  // The client confirms the sum on the screen; if it has changed meanwhile, the page must reload
  if (input.amount !== amount) return { status: 409, body: {} };

  const { data, error } = await db
    .from('payments')
    .update({ status: 'paid', amount, paid_by: author, paid_at: new Date().toISOString() })
    .eq('project_id', link.project_id)
    .eq('week', input.week)
    .eq('status', 'ready')
    .select('status, amount, paid_by, paid_at');
  if (error) throw error;
  return data.length ? { status: 200, body: { payment: { ...data[0], amount } } } : { status: 409, body: {} };
}

async function handle(link: Link, input: Input): Promise<Result> {
  switch (input.action) {
    case 'open':
      return open(link);
    case 'files':
      return isDay(input.week)
        ? { status: 200, body: { files: await signFiles(link, await findRecords(link, { week: input.week })) } }
        : { status: 200, body: { files: await signFiles(link, (await findRecords(link)).filter((row) => !row.week)) } };
    case 'comment':
      return link.preview ? READ_ONLY : addComment(link, input);
    case 'accept':
      return link.preview ? READ_ONLY : accept(link, input);
    case 'paid':
      return link.preview ? READ_ONLY : markPaid(link, input);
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
