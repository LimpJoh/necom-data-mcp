/**
 * Admin-gränssnitt på /admin: inloggning (MCP_LOGIN_PASSWORD), varumärkesregister, inställningar, hälsotavla.
 * Server-renderad HTML, inga externa beroenden. CSRF-token per session, httpOnly-cookie, lösenordsspärr.
 */
import express, { type Request, type Response, type NextFunction, type Router } from 'express';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { config } from '../config.js';
import { brands, brandCard } from '../brands.js';
import { loadStore, upsertBrand, deleteBrand, updateSettings, storeSync, type StoredBrand } from '../store.js';
import { checkAll, checkBrand, serviceAccountEmail } from './health.js';
import { readJournal, appendJournal, brandStatus, ENTRY_TYPES, type EntryType } from '../journal.js';
import { listChannels, readMessages, markSeen, addMessage, archiveChannel, deleteChat, chatApiKey, ntfyTopic, summary as chatSummary } from '../chat.js';
import { enrichedMap, syncFromGraph, loadNotes, saveNotes } from '../meta/map.js';
import { googleLoginEnabled } from '../auth/provider.js';
import { newPkce, googleAuthorizeUrl, googleExchange } from '../auth/google.js';

const GOOGLE_BTN = '<a href="/admin/login/google" style="display:flex;gap:.6rem;align-items:center;justify-content:center;padding:.7rem;border-radius:8px;background:#fff;color:#1f2937;font-weight:600;text-decoration:none;margin:.5rem 0 1rem"><svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9.1 3.6l6.8-6.8C35.8 2.4 30.3 0 24 0 14.6 0 6.6 5.4 2.6 13.3l7.9 6.1C12.4 13.7 17.7 9.5 24 9.5z"/><path fill="#4285F4" d="M46.1 24.5c0-1.6-.1-3.1-.4-4.5H24v9h12.4c-.5 2.9-2.2 5.3-4.6 7l7.2 5.6c4.2-3.9 7.1-9.6 7.1-17.1z"/><path fill="#FBBC05" d="M10.5 28.6c-.5-1.4-.8-3-.8-4.6s.3-3.2.8-4.6l-7.9-6.1C1 16.6 0 20.2 0 24s1 7.4 2.6 10.7l7.9-6.1z"/><path fill="#34A853" d="M24 48c6.5 0 11.9-2.1 15.9-5.8l-7.2-5.6c-2 1.4-4.7 2.3-8.7 2.3-6.3 0-11.6-4.2-13.5-9.9l-7.9 6.1C6.6 42.6 14.6 48 24 48z"/></svg>Logga in med Google</a><p class="muted" style="text-align:center;margin:0 0 .5rem">eller med lösenord</p>';
/** Pågående Google-inloggningar: id (cookie necom_admin_g) -> PKCE-verifier. */
const googlePending = new Map<string, { verifier: string; expiresAt: number }>();

interface Session {
  csrf: string;
  expiresAt: number;
}
const sessions = new Map<string, Session>();
let failed = { count: 0, until: 0 };
const now = () => Math.floor(Date.now() / 1000);

function esc(s: unknown): string {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}

function cookie(req: Request): string | undefined {
  const m = /(?:^|;\s*)necom_admin=([a-f0-9]+)/.exec(req.headers.cookie ?? '');
  return m?.[1];
}

function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const id = cookie(req);
  const s = id ? sessions.get(id) : undefined;
  if (!s || s.expiresAt < now()) {
    res.redirect('/admin/login');
    return;
  }
  s.expiresAt = now() + 3600 * 8;
  (req as unknown as { session: Session }).session = s;
  next();
}

function csrfOk(req: Request): boolean {
  const s = (req as Request & { session?: Session }).session;
  const t = (req.body as Record<string, string>)?._csrf;
  return Boolean(s && t && t.length === s.csrf.length && timingSafeEqual(Buffer.from(t), Buffer.from(s.csrf)));
}

const CSS = `
:root{--bg:#0b1220;--card:#131c2e;--line:#243247;--tx:#e6edf7;--mut:#8ea0b8;--ok:#22c55e;--warn:#f59e0b;--err:#ef4444;--off:#64748b;--acc:#38bdf8}
*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:var(--bg);color:var(--tx)}
a{color:var(--acc);text-decoration:none}a:hover{text-decoration:underline}
header{display:flex;gap:1.5rem;align-items:center;padding:.9rem 1.5rem;border-bottom:1px solid var(--line);background:#0e1628}
header b{font-size:1.05rem}header nav a{margin-right:1rem;color:var(--mut)}header nav a.on{color:var(--tx)}
main{max-width:1100px;margin:0 auto;padding:1.5rem}
h1{font-size:1.4rem;margin:.2rem 0 1rem}h2{font-size:1.05rem;margin:1.4rem 0 .6rem;color:var(--mut);text-transform:uppercase;letter-spacing:.04em}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:1.1rem 1.25rem;margin-bottom:1rem}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:1rem}
.row{display:flex;justify-content:space-between;align-items:center;gap:1rem}
.dot{display:inline-block;width:.7rem;height:.7rem;border-radius:50%;margin-right:.5rem;vertical-align:middle}
.ok{background:var(--ok)}.warn{background:var(--warn)}.err{background:var(--err)}.error{background:var(--err)}.off{background:var(--off)}
.chk{padding:.45rem 0;border-top:1px solid var(--line);font-size:.92rem}.chk:first-child{border-top:0}
.chk small{display:block;color:var(--mut);margin-left:1.2rem}.chk .fix{color:var(--warn)}
.score{font-size:1.6rem;font-weight:700}
label{display:block;font-size:.82rem;color:var(--mut);margin:.7rem 0 .25rem}
input,select,textarea{width:100%;padding:.55rem .7rem;border-radius:8px;border:1px solid var(--line);background:#0b1220;color:var(--tx);font-size:.95rem}
textarea{min-height:120px;font-family:ui-monospace,monospace;font-size:.85rem}
.two{display:grid;grid-template-columns:1fr 1fr;gap:0 1rem}@media(max-width:700px){.two{grid-template-columns:1fr}}
button,.btn{display:inline-block;margin-top:1rem;padding:.6rem 1rem;border:0;border-radius:8px;background:var(--acc);color:#04111f;font-weight:600;cursor:pointer;font-size:.95rem}
.btn.sec{background:#243247;color:var(--tx)}.btn.danger{background:#7f1d1d;color:#fff}
.flash{padding:.7rem 1rem;border-radius:8px;margin-bottom:1rem;background:#0f2a1a;border:1px solid #14532d}.flash.err{background:#2a0f0f;border-color:#7f1d1d}
table{width:100%;border-collapse:collapse;font-size:.9rem}td,th{padding:.5rem .4rem;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
code{background:#0b1220;padding:.1rem .35rem;border-radius:4px;font-size:.85em}
.muted{color:var(--mut)}.small{font-size:.85rem}
`;

function page(title: string, body: string, active = '', flash?: { ok?: string; err?: string }): string {
  const nav = [
    ['/admin', 'Översikt'],
    ['/admin/brands', 'Varumärken'],
    ['/admin/journal', 'Journal'],
    ['/admin/chat', 'Chatt'],
    ['/admin/map', 'Kampanjkarta'],
    ['/admin/settings', 'Inställningar'],
    ['/admin/connect', 'Koppla Claude'],
  ]
    .map(([h, t]) => `<a href="${h}" class="${active === h ? 'on' : ''}">${t}</a>`)
    .join('');
  return `<!doctype html><html lang="sv"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · NeCom Data</title><style>${CSS}</style></head>
<body><header><b>NeCom Data</b><nav>${nav}</nav><span style="margin-left:auto"><a href="/admin/logout" class="muted">Logga ut</a></span></header>
<main>${flash?.ok ? `<div class="flash">${esc(flash.ok)}</div>` : ''}${flash?.err ? `<div class="flash err">${esc(flash.err)}</div>` : ''}${body}</main></body></html>`;
}

function statusClass(s: string): string {
  return s === 'error' ? 'err' : s;
}

function brandForm(b: Partial<StoredBrand>, csrf: string, isNew: boolean): string {
  const v = (k: keyof StoredBrand) => esc((b as Record<string, unknown>)[k] ?? '');
  const sel = (val: string) => (b.platform === val ? 'selected' : '');
  return `<form method="post" action="/admin/brands/save"><input type="hidden" name="_csrf" value="${csrf}">
<div class="card"><h2>Identitet</h2><div class="two">
<div><label>Nyckel (gemener, a–z0–9, ändras inte)</label><input name="key" value="${v('key')}" ${isNew ? '' : 'readonly'} required pattern="[a-z0-9_-]+" placeholder="presentfabriken"></div>
<div><label>Namn</label><input name="name" value="${v('name')}" required placeholder="Presentfabriken"></div>
<div><label>Plattform</label><select name="platform"><option value="woo" ${sel('woo')}>WooCommerce</option><option value="supabase" ${sel('supabase')}>Egen (Next.js + Supabase v_sales)</option><option value="none" ${sel('none')}>Ingen försäljningskälla än</option></select></div>
<div><label>Butikens URL</label><input name="url" value="${v('url')}" placeholder="https://presentfabriken.com"></div></div></div>

<div class="card"><h2>WooCommerce</h2><div class="two">
<div><label>WP-användarnamn (roll Butiksansvarig)</label><input name="woo_user" value="${v('woo_user')}" autocomplete="off"></div>
<div><label>Applikationslösenord ${b.woo_app_password ? '<span class="muted">(sparat – lämna tomt för att behålla)</span>' : ''}</label><input name="woo_app_password" type="password" autocomplete="new-password" placeholder="xxxx xxxx xxxx xxxx xxxx xxxx"></div></div>
<p class="small muted">WP-admin → Användare → Profil → Applikationslösenord → "necom-data-mcp". Order Attribution ska vara på.</p></div>

<div class="card"><h2>Egen plattform (Supabase)</h2><div class="two">
<div><label>Supabase URL</label><input name="supabase_url" value="${v('supabase_url')}" placeholder="https://xxxx.supabase.co"></div>
<div><label>service_role-nyckel ${b.supabase_service_role_key ? '<span class="muted">(sparad – lämna tomt för att behålla)</span>' : ''}</label><input name="supabase_service_role_key" type="password" autocomplete="new-password"></div>
<div><label>Försäljningsvy</label><input name="sales_view" value="${v('sales_view') || 'v_sales'}"></div></div>
<p class="small muted">Vyn skapas med <code>sql/v_sales.sql</code> anpassad till projektets tabeller.</p></div>

<div class="card"><h2>Google</h2><div class="two">
<div><label>GA4 property-ID (siffror)</label><input name="ga4_property" value="${v('ga4_property')}" placeholder="123456789"></div>
<div><label>Search Console-sajt</label><input name="gsc_site" value="${v('gsc_site')}" placeholder="sc-domain:presentfabriken.com"></div></div>
<p class="small muted">Servicekontot ${esc(serviceAccountEmail() ?? '(ladda upp JSON under Inställningar)')} ska vara Redigerare på GA4-propertyn och ha Fullständig behörighet i Search Console.</p></div>

<div class="card"><h2>Meta</h2><div class="two">
<div><label>Annonskonto-ID</label><input name="meta_account" value="${v('meta_account')}"></div>
<div><label>Pixel/dataset-ID</label><input name="meta_pixel" value="${v('meta_pixel')}"></div>
<div><label>Katalog-ID</label><input name="meta_catalog" value="${v('meta_catalog')}"></div></div></div>

<div class="card"><h2>Ekonomi och mål</h2><div class="two">
<div><label>Bruttomarginal %</label><input name="gross_margin_pct" type="number" step="0.1" min="0" max="100" value="${v('gross_margin_pct')}"></div>
<div><label>Mål-MER</label><input name="target_mer" type="number" step="0.1" min="0" value="${v('target_mer')}" placeholder="3"></div>
<div><label>Stripe Connect-konto (valfritt)</label><input name="stripe_account" value="${v('stripe_account')}" placeholder="acct_…"></div>
<div><label>Mollie-profil (valfritt)</label><input name="mollie_profile" value="${v('mollie_profile')}" placeholder="pfl_…"></div>
<div><label>Etsy shop-ID (valfritt)</label><input name="etsy_shop_id" value="${v('etsy_shop_id')}"></div></div>
<label><input type="checkbox" name="allow_writes" value="1" ${b.allow_writes ? 'checked' : ''} style="width:auto;margin-right:.5rem">Tillåt produktändringar via Claude (woo_products_update – varje ändring kräver ditt ja i chatten och loggas)</label>
<label>Anteckningar</label><textarea name="notes">${v('notes')}</textarea>
<button type="submit">Spara</button> <a class="btn sec" href="/admin/brands">Avbryt</a></div></form>`;
}

export function adminRouter(): Router {
  const r = express.Router();
  r.use(express.urlencoded({ extended: false, limit: '1mb' }));

  r.get('/login', (req, res) => {
    const fel = typeof req.query.fel === 'string' ? req.query.fel.slice(0, 200) : '';
    res.type('html').send(`<!doctype html><html lang="sv"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Logga in · NeCom Data</title><style>${CSS}main{max-width:380px;margin-top:10vh}</style></head><body><main><div class="card"><h1>NeCom Data – admin</h1>${fel ? `<p style="color:var(--err)">${esc(fel)}</p>` : ''}${googleLoginEnabled() ? GOOGLE_BTN : ''}<form method="post" action="/admin/login"><label>Lösenord</label><input type="password" name="password" autofocus required><button type="submit">Logga in</button></form></div></main></body></html>`);
  });

  r.post('/login', (req, res) => {
    const { password } = req.body as { password?: string };
    if (failed.until > now()) {
      res.status(429).type('text').send('För många försök. Vänta en minut.');
      return;
    }
    const ok = typeof password === 'string' && password.length === config.loginPassword.length && timingSafeEqual(Buffer.from(password), Buffer.from(config.loginPassword));
    if (!ok) {
      failed.count += 1;
      if (failed.count >= 5) failed = { count: 0, until: now() + 60 };
      res.redirect('/admin/login');
      return;
    }
    failed = { count: 0, until: 0 };
    startSession(res);
  });

  // ---------- Google-inloggning (samma konton som MCP-kopplingen: MCP_GOOGLE_ALLOWED_EMAILS) ----------
  const secure = config.publicUrl.startsWith('https') ? '; Secure' : '';
  const startSession = (res: Response, extraCookies: string[] = []): void => {
    const id = randomBytes(24).toString('hex');
    sessions.set(id, { csrf: randomBytes(16).toString('hex'), expiresAt: now() + 3600 * 8 });
    res.setHeader('Set-Cookie', [...extraCookies, `necom_admin=${id}; Path=/admin; HttpOnly; SameSite=Lax; Max-Age=28800${secure}`]);
    res.redirect('/admin');
  };
  const googleFail = (res: Response, msg: string): void => {
    res.setHeader('Set-Cookie', 'necom_admin_g=; Path=/admin/login; Max-Age=0');
    res.redirect(`/admin/login?fel=${encodeURIComponent(msg)}`);
  };

  r.get('/login/google', (_req, res) => {
    if (!googleLoginEnabled()) {
      res.redirect('/admin/login');
      return;
    }
    for (const [k, v] of googlePending) if (v.expiresAt < now()) googlePending.delete(k);
    const id = randomBytes(16).toString('hex');
    const { verifier, challenge } = newPkce();
    googlePending.set(id, { verifier, expiresAt: now() + 600 });
    res.setHeader('Set-Cookie', `necom_admin_g=${id}; Path=/admin/login; HttpOnly; SameSite=Lax; Max-Age=600${secure}`);
    res.redirect(googleAuthorizeUrl(`${config.publicUrl}/admin/login/google/callback`, challenge));
  });

  r.get('/login/google/callback', async (req, res) => {
    const m = /(?:^|;\s*)necom_admin_g=([a-f0-9]+)/.exec(req.headers.cookie ?? '');
    const pending = m ? googlePending.get(m[1]) : undefined;
    if (m) googlePending.delete(m[1]);
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    if (!pending || pending.expiresAt < now() || !code) {
      googleFail(res, 'Google-inloggningen avbröts eller gick ut. Försök igen.');
      return;
    }
    let email = '';
    try {
      email = await googleExchange(code, pending.verifier);
    } catch (e) {
      console.error(`[admin] Google-inloggning misslyckades: ${e instanceof Error ? e.message : String(e)}`);
      googleFail(res, 'Google-inloggningen misslyckades. Försök igen.');
      return;
    }
    if (!config.googleLogin.allowedEmails.includes(email)) {
      console.warn('[admin] Google-inloggning nekad: kontot finns inte i MCP_GOOGLE_ALLOWED_EMAILS');
      googleFail(res, `${email} har inte åtkomst till admin.`);
      return;
    }
    console.log(`[admin] inloggad med Google: ${email}`);
    startSession(res, ['necom_admin_g=; Path=/admin/login; Max-Age=0']);
  });

  r.get('/logout', (req, res) => {
    const id = cookie(req);
    if (id) sessions.delete(id);
    res.setHeader('Set-Cookie', 'necom_admin=; Path=/admin; Max-Age=0');
    res.redirect('/admin/login');
  });

  r.use(requireAuth);

  // ---------- Översikt / hälsotavla ----------
  r.get('/', async (req, res) => {
    await loadStore();
    const h = await checkAll();
    const cards = h.brands
      .map(
        (b) => `<div class="card"><div class="row"><div><b>${esc(b.name)}</b> <span class="muted small">${esc(b.key)}</span></div><div class="score" style="color:${b.score >= 80 ? 'var(--ok)' : b.score >= 50 ? 'var(--warn)' : 'var(--err)'}">${b.score}</div></div>
${b.checks.map((c) => `<div class="chk"><span class="dot ${statusClass(c.status)}"></span><b>${esc(c.name)}</b> <span class="muted">${esc(c.detail)}</span>${c.fix ? `<small class="fix">→ ${esc(c.fix)}</small>` : ''}</div>`).join('')}
<a class="btn sec" href="/admin/brands/${esc(b.key)}">Redigera</a></div>`,
      )
      .join('');
    const g = h.global.map((c) => `<div class="chk"><span class="dot ${statusClass(c.status)}"></span><b>${esc(c.name)}</b> <span class="muted">${esc(c.detail)}</span>${c.fix ? `<small class="fix">→ ${esc(c.fix)}</small>` : ''}</div>`).join('');
    const warnings = h.brands.flatMap((b) => b.checks.filter((c) => c.status === 'error').map((c) => `${b.name}: ${c.name} – ${c.detail}`));
    res.type('html').send(
      page(
        'Översikt',
        `<h1>Översikt</h1>${warnings.length ? `<div class="flash err"><b>${warnings.length} fel som stoppar data:</b><br>${warnings.map(esc).join('<br>')}</div>` : '<div class="flash">Inga blockerande fel.</div>'}
<div class="card"><h2>Globalt</h2>${g}</div><h2>Varumärken</h2><div class="grid">${cards || '<p class="muted">Inga varumärken än. <a href="/admin/brands/new">Lägg till</a>.</p>'}</div>
<p class="small muted">Kontrollerna körs live vid varje sidladdning (Woo, GA4, Search Console, Supabase).</p>`,
        '/admin',
        req.query.ok ? { ok: String(req.query.ok) } : undefined,
      ),
    );
  });

  // ---------- Varumärken ----------
  r.get('/brands', async (req, res) => {
    await loadStore();
    const st = storeSync();
    const rows = brands()
      .map((b) => {
        const inStore = st.brands.some((x) => x.key === b.key);
        const c = brandCard(b);
        return `<tr><td><b>${esc(b.name)}</b><br><span class="muted small">${esc(b.key)} · ${esc(b.platform)}${inStore ? '' : ' · <i>från .env</i>'}</span></td>
<td class="small">${c.woo_configured || c.supabase_configured ? '✓ försäljning' : '– försäljning'}<br>${c.ga4_property ? '✓ GA4' : '– GA4'} · ${c.gsc_site ? '✓ GSC' : '– GSC'}<br>${c.meta_account ? '✓ Meta' : '– Meta'} · ${c.gross_margin_pct !== null ? `${c.gross_margin_pct} %` : '– marginal'}</td>
<td><a class="btn sec" href="/admin/brands/${esc(b.key)}">Redigera</a></td></tr>`;
      })
      .join('');
    res.type('html').send(
      page(
        'Varumärken',
        `<div class="row"><h1>Varumärken</h1><a class="btn" href="/admin/brands/new">+ Nytt varumärke</a></div><div class="card"><table><thead><tr><th>Varumärke</th><th>Källor</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>
<p class="small muted">Varumärken från .env visas här och kan tas över genom att redigera och spara – då gäller det som sparats här.</p>`,
        '/admin/brands',
        req.query.ok ? { ok: String(req.query.ok) } : req.query.err ? { err: String(req.query.err) } : undefined,
      ),
    );
  });

  r.get('/brands/new', (req, res) => {
    const s = (req as unknown as { session: Session }).session;
    res.type('html').send(page('Nytt varumärke', `<h1>Nytt varumärke</h1>${brandForm({ platform: 'woo' }, s.csrf, true)}`, '/admin/brands'));
  });

  r.get('/brands/:key', async (req, res) => {
    await loadStore();
    const s = (req as unknown as { session: Session }).session;
    const key = String(req.params.key);
    const stored = storeSync().brands.find((x) => x.key === key);
    const env = brands().find((x) => x.key === key);
    if (!stored && !env) {
      res.redirect('/admin/brands?err=Okänt varumärke');
      return;
    }
    const b: Partial<StoredBrand> = stored ?? {
      key,
      name: env!.name,
      platform: env!.platform,
      url: env!.url,
      woo_user: env!.woo?.user,
      woo_app_password: env!.woo?.appPassword,
      supabase_url: env!.supabase?.url,
      supabase_service_role_key: env!.supabase?.serviceRoleKey,
      sales_view: env!.supabase?.salesView,
      ga4_property: env!.ga4Property,
      gsc_site: env!.gscSite,
      meta_account: env!.metaAccount,
      meta_pixel: env!.metaPixel,
      meta_catalog: env!.metaCatalog,
      gross_margin_pct: env!.grossMarginPct,
      target_mer: env!.targetMer,
      stripe_account: env!.stripeAccount,
      mollie_profile: env!.mollieProfile,
      etsy_shop_id: env!.etsyShopId,
    };
    let health = '';
    if (req.query.check && env) {
      const h = await checkBrand(env);
      health = `<div class="card"><h2>Kontroll</h2>${h.checks.map((c) => `<div class="chk"><span class="dot ${statusClass(c.status)}"></span><b>${esc(c.name)}</b> <span class="muted">${esc(c.detail)}</span>${c.fix ? `<small class="fix">→ ${esc(c.fix)}</small>` : ''}</div>`).join('')}</div>`;
    }
    res.type('html').send(
      page(
        b.name ?? key,
        `<div class="row"><h1>${esc(b.name ?? key)}</h1><div><a class="btn sec" href="/admin/brands/${esc(key)}?check=1">Testa kopplingar</a> <form method="post" action="/admin/brands/delete" style="display:inline" onsubmit="return confirm('Ta bort ${esc(key)} ur registret?')"><input type="hidden" name="_csrf" value="${s.csrf}"><input type="hidden" name="key" value="${esc(key)}"><button class="btn danger" type="submit">Ta bort</button></form></div></div>${health}${brandForm(b, s.csrf, false)}`,
        '/admin/brands',
        req.query.ok ? { ok: String(req.query.ok) } : undefined,
      ),
    );
  });

  r.post('/brands/save', async (req, res) => {
    if (!csrfOk(req)) {
      res.status(403).send('CSRF');
      return;
    }
    const f = req.body as Record<string, string>;
    const key = (f.key ?? '').trim().toLowerCase();
    if (!/^[a-z0-9_-]+$/.test(key)) {
      res.redirect('/admin/brands?err=Ogiltig nyckel');
      return;
    }
    const num = (v: string) => (v === undefined || v === '' ? undefined : Number(v));
    const b: StoredBrand = {
      key,
      name: (f.name ?? key).trim(),
      platform: (['woo', 'supabase', 'none'].includes(f.platform) ? f.platform : 'none') as StoredBrand['platform'],
      url: f.url?.trim().replace(/\/$/, '') || undefined,
      woo_user: f.woo_user?.trim() || undefined,
      woo_app_password: f.woo_app_password?.trim() || undefined,
      supabase_url: f.supabase_url?.trim().replace(/\/$/, '') || undefined,
      supabase_service_role_key: f.supabase_service_role_key?.trim() || undefined,
      sales_view: f.sales_view?.trim() || 'v_sales',
      ga4_property: f.ga4_property?.trim() || undefined,
      gsc_site: f.gsc_site?.trim() || undefined,
      meta_account: f.meta_account?.trim() || undefined,
      meta_pixel: f.meta_pixel?.trim() || undefined,
      meta_catalog: f.meta_catalog?.trim() || undefined,
      gross_margin_pct: num(f.gross_margin_pct),
      target_mer: num(f.target_mer),
      stripe_account: f.stripe_account?.trim() || undefined,
      mollie_profile: f.mollie_profile?.trim() || undefined,
      etsy_shop_id: f.etsy_shop_id?.trim() || undefined,
      allow_writes: f.allow_writes === '1',
      notes: f.notes?.trim() || undefined,
    };
    // Om varumärket bara finns i .env och lösenordsfält lämnats tomma: ta med .env-värdena
    const env = brands().find((x) => x.key === key);
    if (env && !storeSync().brands.some((x) => x.key === key)) {
      b.woo_app_password ??= env.woo?.appPassword;
      b.supabase_service_role_key ??= env.supabase?.serviceRoleKey;
    }
    await upsertBrand(b);
    res.redirect(`/admin/brands/${key}?ok=Sparat&check=1`);
  });

  r.post('/brands/delete', async (req, res) => {
    if (!csrfOk(req)) {
      res.status(403).send('CSRF');
      return;
    }
    await deleteBrand(String((req.body as Record<string, string>).key));
    res.redirect('/admin/brands?ok=Borttaget ur registret (finns det i .env visas det fortfarande därifrån)');
  });

  // ---------- Inställningar ----------
  r.get('/settings', async (req, res) => {
    await loadStore();
    const s = (req as unknown as { session: Session }).session;
    const st = storeSync().settings;
    const has = (v: string) => (v ? '<span class="muted">(sparad – lämna tomt för att behålla)</span>' : '');
    res.type('html').send(
      page(
        'Inställningar',
        `<h1>Inställningar</h1>
<form method="post" action="/admin/settings/google" enctype="application/x-www-form-urlencoded"><input type="hidden" name="_csrf" value="${s.csrf}"><div class="card"><h2>Google (GA4 + Search Console)</h2>
<p class="small muted">Nuvarande servicekonto: <b>${esc(serviceAccountEmail() ?? 'inget')}</b>. Klistra in hela JSON-nyckeln från Google Cloud (IAM → Servicekonton → Nycklar). Aktivera <i>Google Analytics Data API</i> och <i>Search Console API</i> i projektet.</p>
<label>Servicekonto-JSON</label><textarea name="ga4_json" placeholder='{"type":"service_account", ...}'></textarea><button type="submit">Spara JSON</button></div></form>

<form method="post" action="/admin/settings/save"><input type="hidden" name="_csrf" value="${s.csrf}">
<div class="card"><h2>Betalleverantörer</h2><div class="two">
<div><label>Stripe restricted key ${has(config.stripeSecretKey)}</label><input name="stripe_secret_key" type="password" autocomplete="new-password" placeholder="rk_live_…"></div>
<div><label>Mollie organisationstoken ${has(config.mollieAccessToken)}</label><input name="mollie_access_token" type="password" autocomplete="new-password"></div></div></div>
<div class="card"><h2>Meta (kampanjkartan)</h2>
<div><label>System user-token, behörighet <code>ads_read</code> ${has(config.metaAccessToken)}</label><input name="meta_access_token" type="password" autocomplete="new-password" placeholder="EAAG…"></div>
<p class="small muted">Business Manager → Företagsinställningar → Användare → Systemanvändare → Lägg till → tilldela annonskontona (läsbehörighet) → Generera token med <code>ads_read</code>, ingen utgångstid. Servern synkar kampanj → adset → annons med bilder och nyckeltal vid start och var 6:e timme; "Synka nu" finns på kartan.</p></div>
<div class="card"><h2>Ops-lager (skrivande verktyg för nya projekt)</h2>
<label><input type="checkbox" name="ops_enabled" value="1" ${config.ops.enabled ? 'checked' : ''} style="width:auto;margin-right:.5rem">Aktivera ops_*-verktyg (kräver omstart av containern: <code>docker compose restart</code>)</label>
<div class="two">
<div><label>GitHub fine-grained token ${has(config.ops.githubToken)}</label><input name="ops_github_token" type="password" autocomplete="new-password"></div>
<div><label>GitHub-ägare</label><input name="ops_github_owner" value="${esc(config.ops.githubOwner)}" placeholder="LimpJoh"></div>
<div><label>Supabase access token ${has(config.ops.supabaseAccessToken)}</label><input name="ops_supabase_access_token" type="password" autocomplete="new-password"></div>
<div><label>Supabase org-ID</label><input name="ops_supabase_org_id" value="${esc(config.ops.supabaseOrgId)}"></div>
<div><label>Hostinger API-token ${has(config.ops.hostingerToken)}</label><input name="ops_hostinger_token" type="password" autocomplete="new-password"></div>
<div><label>VPS IP</label><input name="ops_vps_ip" value="${esc(config.ops.vpsIp)}" placeholder="76.13.11.64"></div>
<div><label>SSH-användare på VPS:en</label><input name="ops_ssh_user" value="${esc(config.ops.sshUser)}"></div></div>
<p class="small muted">SSH-nyckel: lägg den privata nyckeln som <code>${esc(config.ops.sshKeyFile)}</code> (ägare 10001, chmod 600).</p>
<button type="submit">Spara</button></div></form>
<p class="small muted">Senast ändrat: ${esc(st.updated_at ?? '–')}. Allt sparas krypterat i <code>data/store.enc</code>.</p>`,
        '/admin/settings',
        req.query.ok ? { ok: String(req.query.ok) } : req.query.err ? { err: String(req.query.err) } : undefined,
      ),
    );
  });

  r.post('/settings/save', async (req, res) => {
    if (!csrfOk(req)) {
      res.status(403).send('CSRF');
      return;
    }
    const f = req.body as Record<string, string>;
    await updateSettings({
      stripe_secret_key: f.stripe_secret_key?.trim(),
      mollie_access_token: f.mollie_access_token?.trim(),
      meta_access_token: f.meta_access_token?.trim(),
      ops_enabled: f.ops_enabled === '1',
      ops_github_token: f.ops_github_token?.trim(),
      ops_github_owner: f.ops_github_owner?.trim(),
      ops_supabase_access_token: f.ops_supabase_access_token?.trim(),
      ops_supabase_org_id: f.ops_supabase_org_id?.trim(),
      ops_hostinger_token: f.ops_hostinger_token?.trim(),
      ops_vps_ip: f.ops_vps_ip?.trim(),
      ops_ssh_user: f.ops_ssh_user?.trim(),
    });
    res.redirect('/admin/settings?ok=Sparat');
  });

  r.post('/settings/google', async (req, res) => {
    if (!csrfOk(req)) {
      res.status(403).send('CSRF');
      return;
    }
    const raw = String((req.body as Record<string, string>).ga4_json ?? '').trim();
    try {
      const j = JSON.parse(raw) as { type?: string; client_email?: string; private_key?: string };
      if (j.type !== 'service_account' || !j.client_email || !j.private_key) throw new Error('Inte en servicekonto-nyckel');
      await fs.mkdir(config.dataDir, { recursive: true });
      await fs.writeFile(config.ga4Credentials, raw, { mode: 0o600 });
      const { listeners } = await import('../store.js');
      for (const l of listeners) l();
      res.redirect(`/admin/settings?ok=Servicekonto sparat: ${encodeURIComponent(j.client_email)}`);
    } catch (e) {
      res.redirect(`/admin/settings?err=${encodeURIComponent((e as Error).message)}`);
    }
  });

  // ---------- Koppla Claude ----------
  r.get('/connect', (_req, res) => {
    res.type('html').send(
      page(
        'Koppla Claude',
        `<h1>Koppla Claude</h1><div class="card"><ol class="small" style="line-height:1.8">
<li>claude.ai → Inställningar → Connectors → <b>Lägg till anpassad connector</b>.</li>
<li>Namn <code>NeCom Data</code>, URL <code>${esc(config.publicUrl)}/mcp</code>, OAuth-fälten tomma.</li>
<li>Klicka Anslut och ange samma lösenord som här.</li>
<li>Slå på connectorn i varje projekt/chatt som ska använda den. Testa med "brand_list".</li></ol>
<p class="muted small">Tvinga ny inloggning för alla: stoppa containern, radera <code>data/oauth-state.json</code>, starta.</p></div>`,
        '/admin/connect',
      ),
    );
  });

  // ---------- Journal ----------
  r.get('/journal', async (req, res) => {
    await loadStore();
    const s = (req as unknown as { session: Session }).session;
    const brand = typeof req.query.brand === 'string' ? req.query.brand : '';
    const type = typeof req.query.type === 'string' ? req.query.type : '';
    let all = await readJournal(brand || undefined);
    if (type) all = all.filter((e) => e.type === type);
    all.sort((a, b) => (a.ts < b.ts ? 1 : -1));
    const keys = ['platform', ...brands().map((b) => b.key)];
    const overview = await Promise.all(keys.map(async (k) => ({ k, s: await brandStatus(k, 1) })));
    const ov = overview
      .map(({ k, s: st }) => `<tr><td><a href="/admin/journal?brand=${esc(k)}"><b>${esc(k)}</b></a></td><td class="small">${st.last_change ? `${esc(st.last_change.title)} <span class="muted">(${st.last_change.days_ago} d sedan)</span>` : '<span class="muted">–</span>'}</td><td class="small">${st.next_check ? `<span style="color:${st.next_check_due ? 'var(--warn)' : 'inherit'}">${esc(st.next_check)}</span>` : '<span class="muted">–</span>'}</td><td class="small">${st.open_issues.length || '<span class="muted">0</span>'}</td></tr>`)
      .join('');
    const rows = all
      .slice(0, 200)
      .map(
        (e) => `<tr><td class="small muted" style="white-space:nowrap">${esc(e.ts.replace('T', ' ').slice(0, 16))}</td><td class="small">${esc(e.brand)}</td><td><code>${esc(e.type)}</code>${e.resolved ? ' <span class="muted small">löst</span>' : ''}</td><td><b>${esc(e.title)}</b>${e.detail ? `<br><span class="small muted">${esc(e.detail).slice(0, 600)}</span>` : ''}${e.metrics ? `<br><span class="small">${esc(Object.entries(e.metrics).map(([k, v]) => `${k}=${v}`).join(' · '))}</span>` : ''}${e.next_check ? `<br><span class="small" style="color:var(--warn)">checkpoint ${esc(e.next_check)}</span>` : ''}<br><span class="small muted">${esc(e.source ?? '')} · ${esc(e.id)}</span></td></tr>`,
      )
      .join('');
    const opts = (cur: string, list: readonly string[]) => list.map((x) => `<option value="${esc(x)}" ${x === cur ? 'selected' : ''}>${esc(x)}</option>`).join('');
    res.type('html').send(
      page(
        'Journal',
        `<h1>Journal</h1>
<div class="card"><h2>Läge per varumärke</h2><table><thead><tr><th>Varumärke</th><th>Senaste ändring</th><th>Nästa checkpoint</th><th>Öppna problem</th></tr></thead><tbody>${ov}</tbody></table></div>
<div class="card"><h2>Ny post</h2><form method="post" action="/admin/journal/add"><input type="hidden" name="_csrf" value="${s.csrf}"><div class="two">
<div><label>Varumärke</label><select name="brand">${opts(brand, keys)}</select></div>
<div><label>Typ</label><select name="type">${opts('note', ENTRY_TYPES)}</select></div>
<div><label>Rubrik</label><input name="title" required maxlength="200"></div>
<div><label>Checkpoint (datum, valfritt)</label><input name="next_check" type="date"></div></div>
<label>Detaljer</label><textarea name="detail" style="min-height:70px"></textarea><button>Spara post</button></form></div>
<div class="card"><form method="get" class="row"><div style="flex:1"><label>Varumärke</label><select name="brand"><option value="">alla</option>${opts(brand, keys)}</select></div><div style="flex:1"><label>Typ</label><select name="type"><option value="">alla</option>${opts(type, ENTRY_TYPES)}</select></div><div><button class="btn sec" style="margin-top:1.6rem">Filtrera</button></div></form>
<table><thead><tr><th>När</th><th>Varumärke</th><th>Typ</th><th>Post</th></tr></thead><tbody>${rows || '<tr><td colspan="4" class="muted">Inga poster än. Claude loggar automatiskt vid ändringar, beslut och rapporter.</td></tr>'}</tbody></table>
<p class="small muted">Visar ${Math.min(all.length, 200)} av ${all.length}. En fil per varumärke: <code>data/journal/&lt;brand&gt;.jsonl</code>.</p></div>`,
        '/admin/journal',
        req.query.ok ? { ok: String(req.query.ok) } : undefined,
      ),
    );
  });

  r.post('/journal/add', async (req, res) => {
    if (!csrfOk(req)) return res.status(403).send('CSRF');
    const f = req.body as Record<string, string>;
    const type = (ENTRY_TYPES as readonly string[]).includes(f.type) ? (f.type as EntryType) : 'note';
    if (!f.title?.trim()) return res.redirect('/admin/journal');
    await appendJournal({ brand: f.brand || 'platform', type, title: f.title.trim().slice(0, 200), detail: f.detail?.trim() || undefined, next_check: /^\d{4}-\d{2}-\d{2}$/.test(f.next_check ?? '') ? f.next_check : undefined, source: 'admin' });
    return res.redirect('/admin/journal?ok=Post+sparad');
  });

  // ---------- Chatt ----------
  r.get('/chat', async (req, res) => {
    const s = (req as unknown as { session: Session }).session;
    const list = await listChannels();
    const current = typeof req.query.channel === 'string' && list.some((c) => c.id === req.query.channel) ? String(req.query.channel) : '';
    let thread = '';
    if (current) {
      const ch = list.find((c) => c.id === current)!;
      const old = ch.archive.find((a) => a.n === Number(req.query.thread));
      const messages = await readMessages(current, undefined, 500, old ? old.n : undefined);
      if (!old) await markSeen(current, 'owner');
      const hidden = `<input type="hidden" name="_csrf" value="${s.csrf}"><input type="hidden" name="channel" value="${esc(current)}">`;
      const archive = ch.archive.length
        ? `<p class="small">Arkiverade samtal: ${[...ch.archive].reverse().map((a) => `<a href="/admin/chat?channel=${encodeURIComponent(current)}&thread=${a.n}">${esc(a.started.slice(0, 10))} (${a.count})</a>`).join(' · ')}${old ? ` · <a href="/admin/chat?channel=${encodeURIComponent(current)}">Till det öppna samtalet</a>` : ''}</p>`
        : '';
      const tools = old
        ? `<details style="margin-top:.75rem"><summary class="small">Radera det här samtalet</summary><form method="post" action="/admin/chat/delete">${hidden}<input type="hidden" name="thread" value="${old.n}"><p class="small">Samtalet tas bort för gott och går inte att få tillbaka.</p><button class="btn sec">Radera samtalet</button></form></details>`
        : `<div class="row" style="margin-top:.75rem;gap:1rem"><form method="post" action="/admin/chat/archive">${hidden}<button class="btn sec" ${ch.open_count ? '' : 'disabled'}>Arkivera och börja ny chatt</button></form>
<details><summary class="small">Radera</summary><form method="post" action="/admin/chat/delete">${hidden}<input type="hidden" name="thread" value="${ch.thread}"><p class="small">Det öppna samtalet tas bort för gott.</p><button class="btn sec">Radera samtalet</button></form>
<form method="post" action="/admin/chat/delete">${hidden}<p class="small">Hela kanalen med alla arkiverade samtal tas bort för gott.</p><button class="btn sec">Radera hela kanalen</button></form></details></div>`;
      thread = `<div class="card"><h2>${esc(ch.title)} <span class="muted small">${esc(ch.id)}${old ? ` · arkiverat ${esc(old.ended.slice(0, 10))}` : ''}</span></h2>${archive}
<div id="thread" style="max-height:55vh;overflow:auto;display:flex;flex-direction:column;gap:.5rem;padding:.25rem">${messages
        .map(
          (m) => `<div style="max-width:78%;align-self:${m.from === 'owner' ? 'flex-end' : 'flex-start'};background:${m.from === 'owner' ? 'rgba(90,140,255,.18)' : 'rgba(127,127,127,.14)'};border-radius:12px;padding:.5rem .75rem"><div class="small muted">${esc(m.author)} · ${esc(m.ts.replace('T', ' ').slice(0, 16))}</div><div style="white-space:pre-wrap;overflow-wrap:anywhere">${esc(m.text)}</div></div>`,
        )
        .join('')}</div>
${old ? '' : `<form method="post" action="/admin/chat/reply" style="margin-top:.75rem">${hidden}
<textarea name="text" required maxlength="4000" placeholder="Skriv ett svar" style="min-height:70px" autofocus></textarea><button>Skicka</button></form>`}${tools}</div>
<script>var t=document.getElementById('thread');t.scrollTop=t.scrollHeight;var last=${JSON.stringify(ch.last_ts)};setInterval(function(){fetch('/admin/chat/poll').then(function(r){return r.json()}).then(function(d){var f=document.querySelector('textarea[name=text]');if(d.latest>last&&f&&!f.value)location.reload()})},8000)</script>`;
    }
    const rows = list
      .map((c) => `<tr><td><a href="/admin/chat?channel=${encodeURIComponent(c.id)}"><b>${esc(c.title)}</b></a>${c.unread.owner && c.id !== current ? ` <span style="background:var(--warn);color:#000;border-radius:999px;padding:0 .45rem;font-size:.75rem">${c.unread.owner}</span>` : ''}<br><span class="small muted">${esc(c.id)}</span></td><td class="small">${c.open_count ? esc(c.last_from === 'owner' ? 'Du: ' : '') + esc(c.last_text) : '<span class="muted">Ingen öppen chatt</span>'}${c.archive.length ? ` <span class="muted">· ${c.archive.length} arkiverade</span>` : ''}</td><td class="small muted" style="white-space:nowrap">${esc(c.last_ts.replace('T', ' ').slice(0, 16))}</td></tr>`)
      .join('');
    res.type('html').send(
      page(
        'Chatt',
        `<h1>Chatt</h1>${thread}
<div class="card"><h2>Kanaler</h2><table><thead><tr><th>Motpart</th><th>Senaste</th><th>När</th></tr></thead><tbody>${rows || '<tr><td colspan="3" class="muted">Inga chattar än. En kanal skapas när en återförsäljare skriver första gången.</td></tr>'}</tbody></table></div>
<div class="card"><h2>Koppling</h2>
<p class="small">Sajterna och Notch når navet på <code>${esc(config.publicUrl)}/chat</code> med nyckeln nedan. Klistra in den i WP-admin under NeCom Core → Chatt, och i Notch. Lägg den aldrig i en webbläsare eller i en chatt.</p>
<details><summary>Visa API-nyckeln</summary><p><code style="overflow-wrap:anywhere">${esc(await chatApiKey())}</code></p></details>
<p class="small">Notiser till mobilen: installera appen ntfy och prenumerera på ämnet <code>${esc(await ntfyTopic())}</code>. Ämnet är slumpat, dela det inte.</p></div>${current ? '' : `<script>var last=${JSON.stringify(list[0]?.last_ts ?? '')};setInterval(function(){fetch('/admin/chat/poll').then(function(r){return r.json()}).then(function(d){if(d.latest>last)location.reload()})},10000)</script>`}`,
        '/admin/chat',
      ),
    );
  });

  r.get('/chat/poll', async (_req, res) => {
    res.json(await chatSummary('owner'));
  });

  r.post('/chat/archive', async (req, res) => {
    if (!csrfOk(req)) return res.status(403).send('CSRF');
    const channel = String((req.body as Record<string, string>).channel ?? '');
    if ((await listChannels()).some((c) => c.id === channel)) await archiveChannel(channel);
    return res.redirect(`/admin/chat?channel=${encodeURIComponent(channel)}`);
  });

  r.post('/chat/delete', async (req, res) => {
    if (!csrfOk(req)) return res.status(403).send('CSRF');
    const f = req.body as Record<string, string>;
    const channel = String(f.channel ?? '');
    if (!(await listChannels()).some((c) => c.id === channel)) return res.redirect('/admin/chat');
    const thread = Number(f.thread) > 0 ? Math.floor(Number(f.thread)) : undefined;
    await deleteChat(channel, thread);
    return res.redirect(thread ? `/admin/chat?channel=${encodeURIComponent(channel)}` : '/admin/chat');
  });

  r.post('/chat/reply', async (req, res) => {
    if (!csrfOk(req)) return res.status(403).send('CSRF');
    const f = req.body as Record<string, string>;
    const channel = String(f.channel ?? '');
    if (f.text?.trim() && (await listChannels()).some((c) => c.id === channel)) await addMessage({ channel, from: 'owner', author: 'Linus', text: f.text });
    return res.redirect(`/admin/chat?channel=${encodeURIComponent(channel)}`);
  });

  // ---------- Kampanjkarta ----------
  r.get('/map', async (req, res) => {
    await loadStore();
    const s = (req as unknown as { session: Session }).session;
    const all = brands().filter((b) => b.metaAccount);
    const brand = typeof req.query.brand === 'string' && all.some((b) => b.key === req.query.brand) ? String(req.query.brand) : all[0]?.key ?? '';
    const tabs = all.map((b) => `<a class="btn ${b.key === brand ? '' : 'sec'}" style="margin:0 .5rem .5rem 0" href="/admin/map?brand=${esc(b.key)}">${esc(b.name)}</a>`).join('');
    const body = `<div class="row"><h1>Kampanjkarta</h1><form method="post" action="/admin/map/sync" style="margin:0"><input type="hidden" name="_csrf" value="${s.csrf}"><input type="hidden" name="brand" value="${esc(brand)}"><button class="btn sec" style="margin:0" ${config.metaAccessToken ? '' : 'disabled title="Lägg in Meta-token under Inställningar"'}>Synka nu</button></form></div>
<div>${tabs || '<p class="muted">Inga varumärken med Meta-konto.</p>'}</div>
<div id="meta" class="card small muted">Laddar…</div>
<div style="display:grid;grid-template-columns:1fr 360px;gap:1rem" id="wrap"><div class="card" style="overflow:auto;padding:0;position:relative;min-height:400px"><div id="graph" style="position:relative;min-width:960px"></div></div>
<div class="card" id="panel"><p class="muted small">Klicka på en nod för detaljer, journal och beskrivning.</p></div></div>
<style>
.node{position:absolute;width:250px;background:#0e1628;border:1px solid var(--line);border-radius:10px;padding:.55rem .7rem;cursor:pointer;font-size:.82rem;box-shadow:0 1px 0 #000}
.node:hover,.node.sel{border-color:var(--acc)}
.node .t{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.node .k{color:var(--mut);display:flex;gap:.6rem;flex-wrap:wrap;margin-top:.25rem}
.node img{width:100%;height:110px;object-fit:cover;border-radius:6px;margin:.35rem 0 .2rem;background:#000}
.g-green{border-left:4px solid var(--ok)}.g-yellow{border-left:4px solid var(--warn)}.g-red{border-left:4px solid var(--err)}.g-grey{border-left:4px solid var(--off)}
.st{font-size:.7rem;padding:.05rem .35rem;border-radius:4px;background:#1f2a3d;color:var(--mut);margin-left:.3rem}
.st.ACTIVE{background:#0f2a1a;color:var(--ok)}.st.PAUSED{background:#2a2410;color:var(--warn)}.st.DISAPPROVED,.st.WITH_ISSUES{background:#2a0f0f;color:var(--err)}
svg.links{position:absolute;left:0;top:0;pointer-events:none}
#panel h3{margin:.2rem 0 .4rem;font-size:1rem}#panel .j{border-top:1px solid var(--line);padding:.4rem 0;font-size:.85rem}
#panel textarea{min-height:80px;font-family:inherit;font-size:.9rem}
@media(max-width:900px){#wrap{grid-template-columns:1fr}}
</style>
<script>
(async function(){
  const brand=${JSON.stringify(brand)};
  const csrf=${JSON.stringify(s.csrf)};
  if(!brand) return;
  const res=await fetch('/admin/map/data?brand='+encodeURIComponent(brand));
  const d=await res.json();
  const fmt=(n,dec)=>n===null||n===undefined?'–':Number(n).toLocaleString('sv-SE',{maximumFractionDigits:dec??0});
  const meta=document.getElementById('meta');
  meta.className='card';
  meta.innerHTML='<div class="row"><div><b>'+esc(d.name)+'</b> <span class="muted small">'+(d.updated_at?'synkad '+d.updated_at.replace('T',' ').slice(0,16)+' ('+d.source+')':'ingen karta än – kör Synka nu eller meta_map_put')+'</span><br><span class="small muted">Mål-MER '+fmt(d.target_mer,1)+' · break-even ROAS '+fmt(d.break_even_roas,2)+'</span></div>'
    +'<div class="small" style="text-align:right"><span class="dot ok"></span>≥ mål <span class="dot warn"></span>≥ break-even <span class="dot err"></span>under <span class="dot off"></span>&lt;100 kr</div></div>'
    +'<div style="margin-top:.6rem"><label>Övergripande beskrivning</label><textarea id="desc" style="min-height:60px">'+esc(d.description||'')+'</textarea><button class="btn sec" style="margin-top:.4rem" onclick="saveNote(\\'\\',document.getElementById(\\'desc\\').value)">Spara beskrivning</button></div>'
    +(d.last_report?'<div class="small" style="margin-top:.6rem"><b>Senaste rapport</b> <span class="muted">'+d.last_report.ts.replace('T',' ').slice(0,16)+'</span><br>'+esc(d.last_report.title)+(d.last_report.detail?'<br><span class="muted">'+esc(d.last_report.detail).slice(0,500)+'</span>':'')+'</div>':'');
  // layout
  const g=document.getElementById('graph');const W=250,X=[20,340,660],H={c:70,s:96,a:200},GAP=14;
  let y=[20,20,20];const nodes=[],links=[];
  function add(col,obj,kind,parent){const h=H[kind];const top=y[col];y[col]+=h+GAP;nodes.push({col,obj,kind,top,h,id:obj.id});if(parent)links.push([parent,obj.id]);return obj.id;}
  for(const c of d.campaigns){const cid=add(0,c,'c');for(const sset of c.adsets){const sTop=y[1];const sid=add(1,sset,'s',cid);y[2]=Math.max(y[2],sTop);for(const a of sset.ads)add(2,a,'a',sid);
      // adset minst lika hög som sina annonser
      y[1]=Math.max(y[1],y[2]);}
    y[0]=Math.max(y[0],y[1],y[2]);y[1]=y[0];y[2]=y[0];}
  const total=Math.max(y[0],y[1],y[2])+20;g.style.height=total+'px';
  const byId={};
  for(const n of nodes){const o=n.obj,m=o.m7||{};const el=document.createElement('div');el.className='node g-'+o.grade;el.style.left=X[n.col]+'px';el.style.top=n.top+'px';
    const img=n.kind==='a'&&o.creative&&(o.creative.image_url||o.creative.thumbnail_url)?'<img src="'+esc(o.creative.image_url||o.creative.thumbnail_url)+'" loading="lazy">':'';
    const budget=o.daily_budget?'<span>'+fmt(o.daily_budget)+' kr/d</span>':'';
    el.innerHTML='<div class="t" title="'+esc(o.name)+'">'+esc(o.name)+'<span class="st '+esc(o.status)+'">'+esc(o.status)+'</span></div>'+img+'<div class="k">'+budget+'<span>7d '+fmt(m.spend)+' kr</span><span>'+fmt(m.purchases)+' köp</span><span>CPA '+fmt(m.cpa)+'</span><span>ROAS '+fmt(m.roas,2)+'</span></div>'+(o.note?'<div class="small" style="color:var(--acc);margin-top:.2rem">'+esc(o.note).slice(0,90)+'</div>':'');
    el.onclick=()=>select(n);g.appendChild(el);byId[o.id]=n;n.el=el;}
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');svg.setAttribute('class','links');svg.setAttribute('width',X[2]+W+40);svg.setAttribute('height',total);
  for(const [p,c] of links){const a=byId[p],b=byId[c];if(!a||!b)continue;const x1=X[a.col]+W,y1=a.top+22,x2=X[b.col],y2=b.top+22;const path=document.createElementNS('http://www.w3.org/2000/svg','path');path.setAttribute('d','M'+x1+','+y1+' C'+(x1+45)+','+y1+' '+(x2-45)+','+y2+' '+x2+','+y2);path.setAttribute('stroke','#2b3a52');path.setAttribute('fill','none');path.setAttribute('stroke-width','1.5');svg.appendChild(path);}
  g.appendChild(svg);
  function mrow(l,m){m=m||{};return '<tr><td class="muted">'+l+'</td><td>'+fmt(m.spend)+'</td><td>'+fmt(m.purchases)+'</td><td>'+fmt(m.cpa)+'</td><td>'+fmt(m.roas,2)+'</td><td>'+fmt(m.ctr,2)+'</td><td>'+fmt(m.frequency,2)+'</td></tr>';}
  function select(n){for(const x of nodes)x.el.classList.toggle('sel',x===n);const o=n.obj;const kind={c:'Kampanj',s:'Adset',a:'Annons'}[n.kind];
    let h='<h3>'+esc(o.name)+'</h3><div class="small muted">'+kind+' · '+esc(o.id)+' · '+esc(o.status)+(o.objective?' · '+esc(o.objective):'')+(o.optimization_goal?' · '+esc(o.optimization_goal):'')+(o.created_time?' · skapad '+o.created_time.slice(0,10):'')+'</div>';
    if(o.targeting_summary)h+='<div class="small" style="margin-top:.3rem">'+esc(o.targeting_summary)+'</div>';
    if(o.creative){h+=(o.creative.image_url||o.creative.thumbnail_url?'<img src="'+esc(o.creative.image_url||o.creative.thumbnail_url)+'" style="width:100%;border-radius:8px;margin:.5rem 0">':'')+(o.creative.title?'<div><b>'+esc(o.creative.title)+'</b></div>':'')+(o.creative.body?'<div class="small muted">'+esc(o.creative.body)+'</div>':'');}
    h+='<table style="margin-top:.5rem"><thead><tr><th></th><th>Spend</th><th>Köp</th><th>CPA</th><th>ROAS</th><th>CTR</th><th>Frekv.</th></tr></thead><tbody>'+mrow('7d',o.m7)+mrow('30d',o.m30)+'</tbody></table>';
    h+='<label>Beskrivning / bedömning</label><textarea id="nn">'+esc(o.note||'')+'</textarea><button class="btn sec" style="margin-top:.4rem" onclick="saveNote(\\''+esc(o.id)+'\\',document.getElementById(\\'nn\\').value)">Spara</button>';
    h+='<h3 style="margin-top:1rem">Journal</h3>'+(o.journal.length?o.journal.map(j=>'<div class="j"><span class="muted small">'+j.ts.replace('T',' ').slice(0,16)+' · '+j.type+(j.resolved?' · löst':'')+'</span><br><b>'+esc(j.title)+'</b>'+(j.detail?'<br><span class="small muted">'+esc(j.detail)+'</span>':'')+(j.next_check?'<br><span class="small" style="color:var(--warn)">checkpoint '+j.next_check+'</span>':'')+'</div>').join(''):'<p class="muted small">Inga journalposter refererar till detta id.</p>');
    document.getElementById('panel').innerHTML=h;}
  window.saveNote=async function(id,text){const f=new URLSearchParams({_csrf:csrf,brand,node_id:id,text});const r=await fetch('/admin/map/note',{method:'POST',body:f});if(r.ok)location.reload();else alert('Kunde inte spara');};
  function esc(x){return String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
})();
</script>`;
    res.type('html').send(page('Kampanjkarta', body, '/admin/map', req.query.ok ? { ok: String(req.query.ok) } : req.query.err ? { err: String(req.query.err) } : undefined));
  });

  r.get('/map/data', async (req, res) => {
    try {
      await loadStore();
      res.json(await enrichedMap(String(req.query.brand ?? '')));
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });

  r.post('/map/sync', async (req, res) => {
    if (!csrfOk(req)) return res.status(403).send('CSRF');
    const brand = String((req.body as Record<string, string>).brand ?? '');
    try {
      if (!config.metaAccessToken) throw new Error('Ingen Meta-token – lägg in under Inställningar.');
      const m = await syncFromGraph(brands().find((b) => b.key === brand)!, config.metaAccessToken);
      return res.redirect(`/admin/map?brand=${encodeURIComponent(brand)}&ok=${encodeURIComponent(`Synkad: ${m.campaigns.length} kampanjer`)}`);
    } catch (e) {
      return res.redirect(`/admin/map?brand=${encodeURIComponent(brand)}&err=${encodeURIComponent((e as Error).message)}`);
    }
  });

  r.post('/map/note', async (req, res) => {
    if (!csrfOk(req)) return res.status(403).send('CSRF');
    const f = req.body as Record<string, string>;
    const brand = String(f.brand ?? '');
    if (!brands().some((b) => b.key === brand)) return res.status(400).send('Okänt varumärke');
    const n = await loadNotes(brand);
    const text = String(f.text ?? '').trim().slice(0, 2000);
    if (f.node_id) {
      if (text) n.nodes[f.node_id] = text;
      else delete n.nodes[f.node_id];
    } else n.description = text || undefined;
    await saveNotes(brand, n);
    return res.status(204).end();
  });

  return r;
}
