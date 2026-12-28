// An agent asks to work for a person of the team. Supabase Auth sends the person here to decide.
import { decide, isRefused, requestOf, signIn, signOut, SUPABASE, token } from './account';

const PAGE = '/project/agent/';
/** Where the access may go. Anybody can register an application, so the name alone proves nothing */
const KNOWN = ['claude.ai', 'claude.com', 'chatgpt.com'];
const LOCAL = ['localhost', '127.0.0.1', '[::1]'];

const root = document.querySelector<HTMLElement>('#agent')!;
function show(screen: string, texts: Record<string, string> = {}) {
  for (const [name, text] of Object.entries(texts)) {
    for (const node of root.querySelectorAll(`[data-text="${name}"]`)) node.textContent = text;
  }
  for (const section of root.querySelectorAll<HTMLElement>('[data-screen]')) section.hidden = section.dataset.screen !== screen;
}

function placeOf(address: string) {
  const { protocol, hostname, host } = new URL(address);
  if (protocol === 'http:' && LOCAL.includes(hostname)) return { isKnown: true, name: 'приложение на этом компьютере' };
  return { isKnown: protocol === 'https:' && KNOWN.includes(host), name: `сайт ${host || protocol}` };
}

/** The request waits here while the person signs in with Google */
const KEPT = 'agent-request';
const address = new URLSearchParams(location.search);
const request = address.get('authorization_id') ?? sessionStorage.getItem(KEPT) ?? '';

async function enter() {
  sessionStorage.setItem(KEPT, request);
  await signIn(PAGE);
}

function leave(to: string) {
  sessionStorage.removeItem(KEPT);
  const { isKnown, name } = placeOf(to);
  if (!isKnown) return show('unknown', { place: name });
  show('done');
  location.assign(to);
}

const ACTIONS: Record<string, () => Promise<void>> = {
  'sign-in': enter,
  other: async () => {
    await signOut();
    await enter();
  },
  allow: async () => leave((await decide(request, true)).redirect_url),
  deny: async () => leave((await decide(request, false)).redirect_url),
};
root.addEventListener('click', ({ target }) => {
  const name = (target as HTMLElement).closest<HTMLElement>('[data-do]')?.dataset.do;
  if (name) attempt(ACTIONS[name]!);
});

/** Supabase Auth knows only fresh requests, each is answered once */
async function attempt(work: () => Promise<void>) {
  try {
    await work();
  } catch (error) {
    const status = (error as { status?: number }).status ?? 0;
    if (status < 400 || status >= 500) console.error(error);
    show(status >= 400 && status < 500 ? 'old' : 'broken');
  }
}

attempt(async () => {
  // Inside somebody else's page the button could be covered with another one
  if (top !== self) return show('unknown', { place: 'страница внутри чужого сайта' });
  if (isRefused) return show('stranger');
  if (!request) return show('old');
  const signed = await token();
  if (!signed) return show('sign-in');

  const response = await fetch(`${SUPABASE}/functions/v1/project`, { method: 'POST', body: JSON.stringify({ action: 'projects', token: signed }) });
  if (response.status === 403) return show('stranger');
  if (response.status === 401) return await signOut(), show('sign-in');
  if (!response.ok) throw new Error(`status ${response.status}`);
  const { me } = await response.json();

  const asked = await requestOf(request);
  if (!('authorization_id' in asked)) return leave(asked.redirect_url);
  const { isKnown, name: place } = placeOf(asked.redirect_uri);
  if (isKnown) return show('ask', { name: asked.client.name.slice(0, 60) || 'Агент без имени', me, place });
  await decide(request, false);
  show('unknown', { place });
});
