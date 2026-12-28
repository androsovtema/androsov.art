// The only door to client reports. The page sends the key from its link; a wrong, missing
// or disabled key always gets the same empty 404.
import { createClient } from 'npm:@supabase/supabase-js@2.89.0';

const db = createClient(
  Deno.env.get('SUPABASE_URL')!,
  JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS')!).default,
  { auth: { persistSession: false, autoRefreshToken: false } },
);

const PICTURE_SECONDS = 60 * 60;
const COMMENTS_PER_MINUTE = 10;
const COMMENTS_PER_WEEK = 1000;
const MAX_REQUEST = 16_000;

interface Item {
  type: 'image' | 'compare' | 'link';
  file?: string;
  before?: string;
  after?: string;
}
interface Section {
  title: string;
  items: Item[];
}
interface Link {
  id: string;
  client_id: string;
  week_id: string | null;
  clients: { name: string };
}

const allowedOrigin = (origin: string) =>
  origin === 'https://androsov.art' || /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin);

function reply(origin: string | null, status: number, body?: unknown) {
  const headers: Record<string, string> = { 'Cache-Control': 'no-store', Vary: 'Origin' };
  if (origin && allowedOrigin(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Headers'] = 'content-type';
    headers['Access-Control-Allow-Methods'] = 'POST';
    headers['Access-Control-Max-Age'] = '86400';
  }
  return body === undefined
    ? new Response(null, { status, headers })
    : Response.json(body, { status, headers });
}

/** Unwraps a database answer; details go to the log, never to the visitor */
function must<T>({ data, error }: { data: T; error: unknown }): NonNullable<T> {
  if (error) throw error;
  return data as NonNullable<T>;
}

async function findLink(key: unknown): Promise<Link | null> {
  if (typeof key !== 'string' || !/^[\w-]{43}$/.test(key)) return null;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const { data, error } = await db
    .from('links')
    .select('id, client_id, week_id, clients(name)')
    .eq('key_hash', hash)
    .is('disabled_at', null)
    .maybeSingle();
  if (error) throw error;
  return data as unknown as Link | null;
}

/** Weeks this link may see, newest first */
async function findWeeks(link: Link, id?: string) {
  let query = db
    .from('weeks')
    .select('id, date_from, date_to, sections')
    .eq('client_id', link.client_id)
    .order('date_from', { ascending: false });
  if (link.week_id) query = query.eq('id', link.week_id);
  if (id) query = query.eq('id', id);
  return must(await query);
}

const COMMENT_FIELDS = 'id, week_id, section, file, x, y, author, body, created_at, done_at';

async function signPictures(link: Link, week: { id: string; sections: Section[] }) {
  const files = week.sections.flatMap((section) =>
    section.items.flatMap((item) => [item.file, item.before, item.after].filter((file) => file !== undefined))
  );
  if (!files.length) return {};
  const folder = `${link.client_id}/${week.id}/`;
  const signed = must(
    await db.storage.from('reports').createSignedUrls(files.map((file) => folder + file), PICTURE_SECONDS),
  );
  return Object.fromEntries(signed.map((entry, index) => [files[index], entry.signedUrl]));
}

const isUuid = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);

const isPercent = (value: unknown): value is number =>
  typeof value === 'number' && value >= 0 && value <= 100;

function cleanText(value: unknown, limit: number) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').trim();
  return text && text.length <= limit ? text : null;
}

async function open(link: Link) {
  const weeks = await findWeeks(link);
  const ids = weeks.map((week) => week.id);
  const comments = ids.length
    ? must(await db.from('comments').select(COMMENT_FIELDS).in('week_id', ids).order('created_at').limit(5000))
    : [];
  return {
    client: link.clients.name,
    weeks: weeks.map((week) => ({
      ...week,
      comments: comments.filter((comment) => comment.week_id === week.id),
    })),
    pictures: weeks.length ? await signPictures(link, weeks[0]) : {},
  };
}

async function addComment(link: Link, input: Record<string, unknown>) {
  if (!isUuid(input.week)) return null;
  const [week] = await findWeeks(link, input.week);
  if (!week) return null;

  const author = cleanText(input.author, 60);
  const body = cleanText(input.body, 2000);
  const section = (week.sections as Section[]).find(({ title }) => title === input.section);
  if (!author || !body || !section) return { status: 400 };

  const place: { file: string | null; x: number | null; y: number | null } = { file: null, x: null, y: null };
  if (input.file != null) {
    // "before" pictures are only for comparison, marks go on the delivered work
    const known = section.items.some((item) => (item.type === 'image' ? item.file : item.after) === input.file);
    if (!known || !isPercent(input.x) || !isPercent(input.y)) return { status: 400 };
    Object.assign(place, { file: input.file, x: input.x, y: input.y });
  }

  const minuteAgo = new Date(Date.now() - 60_000).toISOString();
  const count = { count: 'exact', head: true } as const;
  const [recent, total] = await Promise.all([
    db.from('comments').select('id', count).eq('link_id', link.id).gte('created_at', minuteAgo),
    db.from('comments').select('id', count).eq('week_id', week.id),
  ]);
  if (recent.error || total.error) throw recent.error ?? total.error;
  if (recent.count! >= COMMENTS_PER_MINUTE || total.count! >= COMMENTS_PER_WEEK) return { status: 429 };

  const comment = must(
    await db
      .from('comments')
      .insert({ week_id: week.id, link_id: link.id, section: section.title, author, body, ...place })
      .select(COMMENT_FIELDS)
      .single(),
  );
  return { status: 201, comment };
}

Deno.serve(async (request) => {
  const origin = request.headers.get('Origin');
  if (origin && !allowedOrigin(origin)) return reply(origin, 403);
  if (request.method === 'OPTIONS') return reply(origin, 204);

  try {
    // Called on a schedule so the free project is not paused: touches the database, tells nothing
    if (request.method === 'GET') {
      const { error } = await db.from('clients').select('id').limit(1);
      if (error) throw error;
      return reply(origin, 204);
    }
    if (request.method !== 'POST') return reply(origin, 405);

    if (Number(request.headers.get('Content-Length') ?? 0) > MAX_REQUEST) return reply(origin, 413);
    const raw = await request.text();
    if (raw.length > MAX_REQUEST) return reply(origin, 413);
    let input: Record<string, unknown>;
    try {
      input = Object(JSON.parse(raw));
    } catch {
      return reply(origin, 404, {});
    }

    const link = await findLink(input.key);
    if (!link) return reply(origin, 404, {});

    if (input.action === 'open') return reply(origin, 200, await open(link));
    if (input.action === 'pictures' && isUuid(input.week)) {
      const [week] = await findWeeks(link, input.week);
      return week ? reply(origin, 200, { pictures: await signPictures(link, week) }) : reply(origin, 404, {});
    }
    if (input.action === 'comment') {
      const result = await addComment(link, input);
      return result ? reply(origin, result.status, { comment: result.comment }) : reply(origin, 404, {});
    }
    return reply(origin, 404, {});
  } catch (error) {
    console.error(error);
    return reply(origin, 500, {});
  }
});
