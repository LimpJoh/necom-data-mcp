/**
 * Google-inloggning via Supabase Auth (AORA-projektet, samma Google-klient som AORA). PKCE, ingen Supabase-session sparas.
 * Används av admin-panelen (/admin/login/google). Tillåtna konton: MCP_GOOGLE_ALLOWED_EMAILS.
 */
import { randomBytes, createHash } from 'node:crypto';
import { config } from '../config.js';

export function newPkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

export function googleAuthorizeUrl(redirectTo: string, challenge: string): string {
  const u = new URL(`${config.googleLogin.supabaseUrl}/auth/v1/authorize`);
  u.searchParams.set('provider', 'google');
  u.searchParams.set('redirect_to', redirectTo);
  u.searchParams.set('code_challenge', challenge);
  u.searchParams.set('code_challenge_method', 's256');
  return u.toString();
}

/** Byter Supabase-koden mot användaren och returnerar verifierad Google-e-post (gemener). Kastar vid fel. */
export async function googleExchange(code: string, verifier: string): Promise<string> {
  const g = config.googleLogin;
  const r = await fetch(`${g.supabaseUrl}/auth/v1/token?grant_type=pkce`, {
    method: 'POST',
    headers: { apikey: g.supabaseKey, 'content-type': 'application/json' },
    body: JSON.stringify({ auth_code: code, code_verifier: verifier }),
  });
  const data = (await r.json().catch(() => ({}))) as {
    access_token?: string;
    error_description?: string;
    msg?: string;
    user?: { email?: string; email_confirmed_at?: string | null; app_metadata?: { provider?: string; providers?: string[] } };
  };
  if (!r.ok || !data.user) throw new Error(data.error_description || data.msg || `HTTP ${r.status}`);
  const providers = data.user.app_metadata?.providers ?? [data.user.app_metadata?.provider];
  if (!providers.includes('google') || !data.user.email_confirmed_at) throw new Error('inte ett verifierat Google-konto');
  if (data.access_token) {
    void fetch(`${g.supabaseUrl}/auth/v1/logout?scope=local`, { method: 'POST', headers: { apikey: g.supabaseKey, authorization: `Bearer ${data.access_token}` } }).catch(() => undefined);
  }
  return (data.user.email ?? '').toLowerCase();
}
