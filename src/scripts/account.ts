// Sign-in of the team with Google. Loaded only when the page is opened without a client's key.
import { AuthClient, isAuthRetryableFetchError } from '@supabase/auth-js';

export const SUPABASE: string = import.meta.env.PUBLIC_SUPABASE_URL ?? 'https://zytkbostxlepwrhpmgpo.supabase.co';
// Made to be public: it opens nothing by itself, all tables are closed
const PUBLISHABLE_KEY: string = import.meta.env.PUBLIC_SUPABASE_KEY ?? 'sb_publishable_3xH-bfUdPfpEpefRKihDrw_0giQxEzJ';

const auth = new AuthClient({
  url: `${SUPABASE}/auth/v1`,
  headers: { apikey: PUBLISHABLE_KEY },
  storageKey: 'androsov-art',
  flowType: 'pkce',
  detectSessionInUrl: true,
  persistSession: true,
  autoRefreshToken: true,
});

/** The current sign-in, renewed when it is about to end; null when nobody has signed in */
export async function token() {
  const { data, error } = await auth.getSession();
  // No network is not the end of the sign-in
  if (isAuthRetryableFetchError(error)) throw error;
  return data.session?.access_token ?? null;
}

/** Leaves the page for Google and comes back to it */
export async function signIn(page = '/project/') {
  const { error } = await auth.signInWithOAuth({
    provider: 'google',
    options: { redirectTo: location.origin + page, queryParams: { prompt: 'select_account' } },
  });
  if (error) throw error;
}

/** Only on this device: the agents of the person keep working */
export async function signOut() {
  await auth.signOut({ scope: 'local' });
}

// ---------- agents ----------

/** Takes the answer out of what the library returns; an error keeps its status */
async function given<T>(answer: Promise<{ data: T | null; error: Error | null }>) {
  const { data, error } = await answer;
  if (error) throw error;
  return data!;
}

/** Who asks to be let in, or where to go when this person has let it in before */
export const requestOf = (id: string) => given(auth.oauth.getAuthorizationDetails(id));
/** Answers the agent and gives the address where it waits for the answer */
export const decide = (id: string, isAllowed: boolean) =>
  given(auth.oauth[isAllowed ? 'approveAuthorization' : 'denyAuthorization'](id, { skipBrowserRedirect: true }));
export const agents = () => given(auth.oauth.listGrants());
/** The agent loses access at once */
export const disconnect = (id: string) => given(auth.oauth.revokeGrant({ clientId: id }));

/** Read once, at the start: Supabase Auth sends back everybody who has not been invited */
const answer = new URLSearchParams(location.search);
export const isRefused = /not invited/.test(answer.get('error_description') ?? '');
if (answer.has('error')) history.replaceState(null, '', location.pathname);
