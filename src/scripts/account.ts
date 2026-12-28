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
export async function signIn() {
  const { error } = await auth.signInWithOAuth({
    provider: 'google',
    options: { redirectTo: `${location.origin}/project/`, queryParams: { prompt: 'select_account' } },
  });
  if (error) throw error;
}

/** Only on this device: the agents of the person keep working */
export async function signOut() {
  await auth.signOut({ scope: 'local' });
}

/** Read once, at the start: Supabase Auth sends back everybody who has not been invited */
const answer = new URLSearchParams(location.search);
export const isRefused = /not invited/.test(answer.get('error_description') ?? '');
if (answer.has('error')) history.replaceState(null, '', location.pathname);
