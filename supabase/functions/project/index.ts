// The door of the page. A client sends the key from the link, a person of the team sends the sign-in.
import { db } from '../_shared/db.ts';
import { accessByKey, accessOf, accountOf, handle, type Input, matesOf, NOT_FOUND, projectsOf, type Result, startProject } from '../_shared/project.ts';

/** Enough for a long text with 60 pictures and their captions */
const MAX_REQUEST = 64_000;
/** Nobody has signed in, or the sign-in is over */
const SIGN_IN: Result = { status: 401, body: {} };
const NOT_INVITED: Result = { status: 403, body: {} };

const allowedOrigin = (origin: string) =>
  origin === 'https://androsov.art' || /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin);

function reply(origin: string | null, { status, body }: Result) {
  const headers: Record<string, string> = { 'Cache-Control': 'no-store', Vary: 'Origin' };
  if (origin && allowedOrigin(origin)) headers['Access-Control-Allow-Origin'] = origin;
  return body === undefined ? new Response(null, { status, headers }) : Response.json(body, { status, headers });
}

async function answer(input: Input): Promise<Result> {
  if (input.token === undefined) {
    const access = await accessByKey(input.key);
    return access ? handle(access, input) : NOT_FOUND;
  }
  const account = await accountOf(input.token);
  // An agent has a door of its own with fewer actions, its sign-in does not work here
  if (!account || account.agent) return SIGN_IN;
  if (!account.person) return NOT_INVITED;
  if (input.action === 'projects') {
    const [projects, people] = await Promise.all([projectsOf(account.person), matesOf(account.person)]);
    return { status: 200, body: { me: account.person.name, projects, people } };
  }
  if (input.action === 'start') return startProject(account.person, input);
  const access = await accessOf(account.person, input.project);
  return access ? handle(access, input) : NOT_FOUND;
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
    return reply(origin, await answer(input));
  } catch (error) {
    console.error(error);
    return reply(origin, { status: 500, body: {} });
  }
});
