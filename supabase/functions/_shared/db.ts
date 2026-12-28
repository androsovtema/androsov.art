import { createClient } from 'npm:@supabase/supabase-js@2.89.0';

/** With the secret key: every rule about who may do what is in our own code */
export const db = createClient(
  Deno.env.get('SUPABASE_URL')!,
  JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS')!).default,
  { auth: { persistSession: false, autoRefreshToken: false } },
);
