// Public config — GET /.netlify/functions/fixrankings-config
// (also reachable as /app/api/config)
//
// Returns ONLY public config the static frontend needs to talk to Supabase
// directly (sign-up / sign-in / session): the project URL and the ANON key.
// The anon key is public by design — it is safe to ship in the browser and
// is useless without a signed-in session (RLS enforces per-user access).
//
// NO secret is ever returned here: no service-role key, no Stripe secret,
// no PayPal credentials, no webhook secrets. If a new value is ever needed
// by the frontend, check first whether it is genuinely public; secrets
// stay server-side in Netlify env vars only.
//
// Env: SUPABASE_URL, SUPABASE_ANON_KEY.

import { ERR, jsonResponse, requiredEnv } from "./fixrankings-shared.mts";

export default async (req: Request): Promise<Response> => {
  if (req.method !== "GET") return ERR.methodNotAllowed();

  let supabaseUrl: string;
  let supabaseAnonKey: string;
  try {
    supabaseUrl = requiredEnv("SUPABASE_URL");
    supabaseAnonKey = requiredEnv("SUPABASE_ANON_KEY");
  } catch {
    return ERR.unavailable();
  }

  return jsonResponse(200, { supabaseUrl, supabaseAnonKey });
};
