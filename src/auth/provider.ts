/**
 * Minimal OAuth 2.1-provider för en enda ägare (Linus).
 *
 * - Dynamisk klientregistrering (claude.ai registrerar sig själv).
 * - /authorize visar en lösenordssida. Rätt lösenord => auktoriseringskod (PKCE-bunden).
 * - Alternativt "Logga in med Google" via Supabase Auth (AORA-projektet), begränsat till MCP_GOOGLE_ALLOWED_EMAILS.
 * - Access tokens (kort livslängd) + refresh tokens (roterande).
 * - Allt persisteras i en JSON-fil så att PM2-omstarter inte bryter kopplingen.
 *
 * Ingen användardata lagras – bara klienter, koder och tokens.
 */
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Response } from 'express';
import type { OAuthServerProvider, AuthorizationParams } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { InvalidGrantError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { config } from '../config.js';

interface PendingCode {
  clientId: string;
  codeChallenge: string;
  redirectUri: string;
  scopes: string[];
  resource?: string;
  expiresAt: number;
}

interface TokenRecord {
  clientId: string;
  scopes: string[];
  expiresAt: number; // unix sekunder
  resource?: string;
}

interface State {
  clients: Record<string, OAuthClientInformationFull>;
  codes: Record<string, PendingCode>;
  accessTokens: Record<string, TokenRecord>; // nyckel = sha256(token)
  refreshTokens: Record<string, TokenRecord>;
}

const SCOPES = ['read'];

type LoginSession = { client: OAuthClientInformationFull; params: AuthorizationParams; expiresAt: number; pkceVerifier?: string };
type LoginResult = { redirect?: string; html?: string; status: number };

export function googleLoginEnabled(): boolean {
  const g = config.googleLogin;
  return Boolean(g.supabaseUrl && g.supabaseKey && g.allowedEmails.length);
}

function sha(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

function now(): number {
  return Math.floor(Date.now() / 1000);
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

export class OwnerOAuthProvider implements OAuthServerProvider {
  private state: State = { clients: {}, codes: {}, accessTokens: {}, refreshTokens: {} };
  private loaded = false;
  private saving: Promise<void> = Promise.resolve();
  /** Kortlivade inloggningsförsök: loginToken -> params */
  private loginSessions = new Map<string, LoginSession>();
  private failedLogins: { count: number; until: number } = { count: 0, until: 0 };

  async init(): Promise<void> {
    if (this.loaded) return;
    try {
      const raw = await fs.readFile(config.stateFile, 'utf8');
      this.state = { ...this.state, ...JSON.parse(raw) };
    } catch {
      /* första start */
    }
    this.loaded = true;
    this.gc();
  }

  private persist(): void {
    this.saving = this.saving
      .then(async () => {
        await fs.mkdir(path.dirname(config.stateFile), { recursive: true });
        const tmp = `${config.stateFile}.tmp`;
        await fs.writeFile(tmp, JSON.stringify(this.state), { mode: 0o600 });
        await fs.rename(tmp, config.stateFile);
      })
      .catch((err: unknown) => {
        // Får aldrig krascha processen – då tappas klienter/tokens i minnet och inloggningen bryts.
        console.error(`[oauth] kunde inte spara ${config.stateFile}: ${err instanceof Error ? err.message : String(err)}`);
      });
  }

  /** Kontrollerar vid start att state-filen går att skriva, så felet syns i loggen direkt. */
  async checkWritable(): Promise<boolean> {
    try {
      await fs.mkdir(path.dirname(config.stateFile), { recursive: true });
      await fs.access(path.dirname(config.stateFile), fs.constants.W_OK);
      return true;
    } catch {
      console.error(`[oauth] VARNING: ${path.dirname(config.stateFile)} är inte skrivbar – OAuth-klienter och tokens överlever inte en omstart. Kör: chown -R 10001:10001 <data-mappen>`);
      return false;
    }
  }

  private gc(): void {
    const t = now();
    for (const [k, v] of Object.entries(this.state.codes)) if (v.expiresAt < t) delete this.state.codes[k];
    for (const [k, v] of Object.entries(this.state.accessTokens)) if (v.expiresAt < t) delete this.state.accessTokens[k];
    for (const [k, v] of Object.entries(this.state.refreshTokens)) if (v.expiresAt < t) delete this.state.refreshTokens[k];
    for (const [k, v] of this.loginSessions) if (v.expiresAt < t) this.loginSessions.delete(k);
  }

  // ---------- Klienter ----------
  get clientsStore(): OAuthRegisteredClientsStore {
    return {
      getClient: (clientId) => this.state.clients[clientId],
      registerClient: (client) => {
        const full: OAuthClientInformationFull = {
          ...client,
          client_id: randomBytes(16).toString('hex'),
          client_id_issued_at: now(),
        };
        this.state.clients[full.client_id] = full;
        this.persist();
        return full;
      },
    };
  }

  // ---------- Authorize ----------
  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    this.gc();
    const loginToken = randomBytes(24).toString('hex');
    this.loginSessions.set(loginToken, { client, params, expiresAt: now() + 600 });
    res.status(200).type('html').send(loginPage(loginToken, client.client_name ?? 'Claude', null));
  }

  /** Anropas från POST /login. Returnerar redirect-URL eller HTML för nytt försök. */
  async completeLogin(loginToken: string, password: string): Promise<LoginResult> {
    this.gc();
    const session = this.loginSessions.get(loginToken);
    if (!session) return { status: 400, html: errorPage('Inloggningen har gått ut. Starta om kopplingen från Claude.') };

    if (this.failedLogins.until > now()) {
      return { status: 429, html: loginPage(loginToken, session.client.client_name ?? 'Claude', 'För många försök. Vänta en minut.') };
    }
    if (!safeEqual(password, config.loginPassword)) {
      this.failedLogins.count += 1;
      if (this.failedLogins.count >= 5) this.failedLogins = { count: 0, until: now() + 60 };
      return { status: 401, html: loginPage(loginToken, session.client.client_name ?? 'Claude', 'Fel lösenord.') };
    }
    this.failedLogins = { count: 0, until: 0 };
    this.loginSessions.delete(loginToken);
    return this.issueCodeRedirect(session);
  }

  /** Google steg 1: PKCE mot Supabase Auth, som skickar vidare till Google och tillbaka till /login/google/callback. */
  startGoogleLogin(loginToken: string): LoginResult {
    this.gc();
    if (!googleLoginEnabled()) return { status: 404, html: errorPage('Google-inloggning är inte aktiverad.') };
    const session = this.loginSessions.get(loginToken);
    if (!session) return { status: 400, html: errorPage('Inloggningen har gått ut. Starta om kopplingen från Claude.') };
    const verifier = randomBytes(32).toString('base64url');
    session.pkceVerifier = verifier;
    const u = new URL(`${config.googleLogin.supabaseUrl}/auth/v1/authorize`);
    u.searchParams.set('provider', 'google');
    u.searchParams.set('redirect_to', `${config.publicUrl}/login/google/callback`);
    u.searchParams.set('code_challenge', createHash('sha256').update(verifier).digest('base64url'));
    u.searchParams.set('code_challenge_method', 's256');
    return { status: 302, redirect: u.toString() };
  }

  /** Google steg 2: byt Supabase-koden mot användaren, kontrollera e-post mot listan och utfärda vår egen kod. */
  async completeGoogleLogin(loginToken: string, authCode: string, providerError?: string): Promise<LoginResult> {
    this.gc();
    const session = this.loginSessions.get(loginToken);
    if (!session || !session.pkceVerifier) return { status: 400, html: errorPage('Inloggningen har gått ut. Starta om kopplingen från Claude.') };
    const name = session.client.client_name ?? 'Claude';
    if (!authCode) return { status: 400, html: loginPage(loginToken, name, providerError ? `Google: ${providerError}` : 'Google-inloggningen avbröts.') };
    const g = config.googleLogin;
    let email = '';
    try {
      const r = await fetch(`${g.supabaseUrl}/auth/v1/token?grant_type=pkce`, {
        method: 'POST',
        headers: { apikey: g.supabaseKey, 'content-type': 'application/json' },
        body: JSON.stringify({ auth_code: authCode, code_verifier: session.pkceVerifier }),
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
      email = (data.user.email ?? '').toLowerCase();
      // Vi behöver ingen Supabase-session – logga ut den direkt.
      if (data.access_token) {
        void fetch(`${g.supabaseUrl}/auth/v1/logout?scope=local`, { method: 'POST', headers: { apikey: g.supabaseKey, authorization: `Bearer ${data.access_token}` } }).catch(() => undefined);
      }
    } catch (e) {
      console.error(`[oauth] Google-inloggning misslyckades: ${e instanceof Error ? e.message : String(e)}`);
      return { status: 401, html: loginPage(loginToken, name, 'Google-inloggningen misslyckades. Försök igen.') };
    }
    if (!g.allowedEmails.includes(email)) {
      console.warn('[oauth] Google-inloggning nekad: kontot finns inte i MCP_GOOGLE_ALLOWED_EMAILS');
      return { status: 403, html: loginPage(loginToken, name, `${email} har inte åtkomst till NeCom Data.`) };
    }
    this.loginSessions.delete(loginToken);
    console.log(`[oauth] inloggad med Google: ${email}`);
    return this.issueCodeRedirect(session);
  }

  private issueCodeRedirect(session: LoginSession): LoginResult {
    const code = randomBytes(32).toString('hex');
    this.state.codes[sha(code)] = {
      clientId: session.client.client_id,
      codeChallenge: session.params.codeChallenge,
      redirectUri: session.params.redirectUri,
      scopes: session.params.scopes?.length ? session.params.scopes : SCOPES,
      resource: session.params.resource?.toString(),
      expiresAt: now() + 300,
    };
    this.persist();

    const url = new URL(session.params.redirectUri);
    url.searchParams.set('code', code);
    if (session.params.state) url.searchParams.set('state', session.params.state);
    return { status: 302, redirect: url.toString() };
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    const rec = this.state.codes[sha(authorizationCode)];
    if (!rec || rec.clientId !== client.client_id || rec.expiresAt < now()) throw new InvalidGrantError('Ogiltig eller utgången kod');
    return rec.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const key = sha(authorizationCode);
    const rec = this.state.codes[key];
    if (!rec || rec.clientId !== client.client_id || rec.expiresAt < now()) throw new InvalidGrantError('Ogiltig eller utgången kod');
    if (redirectUri && redirectUri !== rec.redirectUri) throw new InvalidGrantError('redirect_uri matchar inte');
    delete this.state.codes[key];
    return this.issueTokens(client.client_id, rec.scopes, resource?.toString() ?? rec.resource);
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    const key = sha(refreshToken);
    const rec = this.state.refreshTokens[key];
    if (!rec || rec.clientId !== client.client_id || rec.expiresAt < now()) throw new InvalidGrantError('Ogiltig refresh token');
    delete this.state.refreshTokens[key]; // rotation
    const granted = scopes?.length ? scopes.filter((s) => rec.scopes.includes(s)) : rec.scopes;
    return this.issueTokens(client.client_id, granted, resource?.toString() ?? rec.resource);
  }

  private issueTokens(clientId: string, scopes: string[], resource?: string): OAuthTokens {
    const access = randomBytes(32).toString('hex');
    const refresh = randomBytes(32).toString('hex');
    const t = now();
    this.state.accessTokens[sha(access)] = { clientId, scopes, expiresAt: t + config.accessTokenTtl, resource };
    this.state.refreshTokens[sha(refresh)] = { clientId, scopes, expiresAt: t + 60 * 60 * 24 * 90, resource };
    this.persist();
    return {
      access_token: access,
      token_type: 'bearer',
      expires_in: config.accessTokenTtl,
      refresh_token: refresh,
      scope: scopes.join(' '),
    };
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const rec = this.state.accessTokens[sha(token)];
    if (!rec) throw new InvalidTokenError('Okänd token');
    if (rec.expiresAt < now()) throw new InvalidTokenError('Token har gått ut');
    return {
      token,
      clientId: rec.clientId,
      scopes: rec.scopes,
      expiresAt: rec.expiresAt,
      resource: rec.resource ? new URL(rec.resource) : undefined,
    };
  }

  async revokeToken(_client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const key = sha(request.token);
    delete this.state.accessTokens[key];
    delete this.state.refreshTokens[key];
    this.persist();
  }
}

// ---------- HTML ----------
function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}

function shell(body: string): string {
  return `<!doctype html><html lang="sv"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>NeCom Data MCP</title>
<style>
body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#0f172a;color:#e2e8f0;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}
.card{background:#1e293b;padding:2rem;border-radius:12px;width:min(92vw,380px);box-shadow:0 10px 30px rgba(0,0,0,.4)}
h1{font-size:1.1rem;margin:0 0 .25rem}p{margin:.25rem 0 1rem;color:#94a3b8;font-size:.9rem}
input{width:100%;box-sizing:border-box;padding:.7rem;border-radius:8px;border:1px solid #334155;background:#0f172a;color:#fff;font-size:1rem}
button{margin-top:1rem;width:100%;padding:.75rem;border:0;border-radius:8px;background:#38bdf8;color:#0f172a;font-weight:600;font-size:1rem;cursor:pointer}
.err{color:#fca5a5;font-size:.9rem;margin-top:.5rem}
.g{display:flex;gap:.6rem;align-items:center;justify-content:center;padding:.75rem;border-radius:8px;background:#fff;color:#1f2937;font-weight:600;text-decoration:none;font-size:1rem}
.or{text-align:center;color:#64748b;font-size:.8rem;margin:1rem 0}
</style></head><body><div class="card">${body}</div></body></html>`;
}

function loginPage(loginToken: string, clientName: string, error: string | null): string {
  return shell(`<h1>Koppla ${esc(clientName)} till NeCom Data</h1>
<p>Logga in för att ge åtkomst till butiks- och analysdata.</p>
${googleLoginEnabled() ? `<a class="g" href="/login/google?t=${esc(loginToken)}"><svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9.1 3.6l6.8-6.8C35.8 2.4 30.3 0 24 0 14.6 0 6.6 5.4 2.6 13.3l7.9 6.1C12.4 13.7 17.7 9.5 24 9.5z"/><path fill="#4285F4" d="M46.1 24.5c0-1.6-.1-3.1-.4-4.5H24v9h12.4c-.5 2.9-2.2 5.3-4.6 7l7.2 5.6c4.2-3.9 7.1-9.6 7.1-17.1z"/><path fill="#FBBC05" d="M10.5 28.6c-.5-1.4-.8-3-.8-4.6s.3-3.2.8-4.6l-7.9-6.1C1 16.6 0 20.2 0 24s1 7.4 2.6 10.7l7.9-6.1z"/><path fill="#34A853" d="M24 48c6.5 0 11.9-2.1 15.9-5.8l-7.2-5.6c-2 1.4-4.7 2.3-8.7 2.3-6.3 0-11.6-4.2-13.5-9.9l-7.9 6.1C6.6 42.6 14.6 48 24 48z"/></svg>Logga in med Google</a><div class="or">eller med lösenord</div>` : ''}
<form method="post" action="/login">
<input type="hidden" name="login_token" value="${esc(loginToken)}">
<input type="password" name="password" placeholder="Lösenord" autofocus autocomplete="current-password" required>
${error ? `<div class="err">${esc(error)}</div>` : ''}
<button type="submit">Godkänn</button></form>`);
}

function errorPage(msg: string): string {
  return shell(`<h1>Det gick inte</h1><p>${esc(msg)}</p>`);
}
