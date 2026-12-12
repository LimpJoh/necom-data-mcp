/**
 * LEDE-verktyg i NeCom Data-MCP:n. Låter Claude styra LEDE direkt från valfri chatt:
 * se sajter, läsa insatslistan, räkna om insikter och markera insatser.
 * Läser LEDE:s Supabase (schema "lede") med service role. Skrivande verktyg kräver confirm=true.
 * Konfig: env LEDE_SUPABASE_URL, LEDE_SUPABASE_SERVICE_ROLE_KEY, LEDE_URL (default 127.0.0.1:3000), LEDE_CRON_SECRET.
 */
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { textResult, errorResult } from '../util.js';

let sb: SupabaseClient | null = null;
function db(): SupabaseClient {
  const url = process.env.LEDE_SUPABASE_URL;
  const key = process.env.LEDE_SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('LEDE är inte konfigurerat (LEDE_SUPABASE_URL / LEDE_SUPABASE_SERVICE_ROLE_KEY).');
  if (!sb) sb = createClient(url, key, { db: { schema: 'lede' }, auth: { persistSession: false } }) as unknown as SupabaseClient;
  return sb;
}

function toDomain(s: string): string {
  let v = (s || '').trim().toLowerCase();
  try {
    if (!/^https?:\/\//.test(v)) v = `https://${v}`;
    v = new URL(v).hostname;
  } catch {
    /* behåll */
  }
  return v.replace(/^www\./, '');
}

type Site = { id: string; name: string; url: string; status: string; company_id: string };

/** Hittar en sajt på id (uuid), domän eller namn. */
async function resolveSite(s: SupabaseClient, site: string): Promise<Site> {
  const { data, error } = await s.from('websites').select('id, name, url, status, company_id').limit(500);
  if (error) throw error;
  const sites = (data ?? []) as Site[];
  const q = site.trim().toLowerCase();
  const dom = toDomain(site);
  const hit =
    sites.find((x) => x.id === site) ??
    sites.find((x) => toDomain(x.url) === dom) ??
    sites.find((x) => x.name.toLowerCase() === q) ??
    sites.find((x) => x.name.toLowerCase().includes(q));
  if (!hit) throw new Error(`Ingen LEDE-sajt matchar "${site}". Tillgängliga: ${sites.map((x) => x.name).join(', ') || '(inga)'}`);
  return hit;
}

export function registerLedeTools(server: McpServer): void {
  server.registerTool(
    'lede_sites',
    {
      title: 'LEDE – kopplade sajter',
      description: 'Listar sajterna i LEDE (namn, URL, status). Anropa först om du inte vet sajtnyckeln.',
      inputSchema: {},
    },
    async () => {
      try {
        const { data, error } = await db().from('websites').select('id, name, url, status').order('name').limit(500);
        if (error) throw error;
        return textResult((data ?? []).map((w) => ({ name: w.name, url: w.url, status: w.status, id: w.id })));
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    'lede_insights',
    {
      title: 'LEDE – insatslista för en sajt',
      description:
        'Hämtar den rankade insatslistan (insikter) för en sajt: insikt → insats → prioritet → tidsåtgång → förväntad effekt. Filtrera på typ/prioritet/status.',
      inputSchema: {
        site: z.string().describe('Sajtens namn, domän eller id (se lede_sites).'),
        status: z.enum(['open', 'doing', 'done', 'dismissed']).optional().describe('Default open.'),
        type: z.string().optional().describe('t.ex. quick_win, product, cluster, ctr, geo, ai_dominans, hygiene'),
        limit: z.number().int().min(1).max(100).optional().describe('Default 25.'),
      },
    },
    async ({ site, status, type, limit }) => {
      try {
        const s = db();
        const w = await resolveSite(s, site);
        let q = s
          .from('insights')
          .select('id, type, title, action, priority, priority_score, effort, expected, source, status, action_kind')
          .eq('website_id', w.id)
          .eq('status', status ?? 'open')
          .order('priority_score', { ascending: false })
          .limit(limit ?? 25);
        if (type) q = q.eq('type', type);
        const { data, error } = await q;
        if (error) throw error;
        return textResult({ site: w.name, status: status ?? 'open', count: (data ?? []).length, insights: data ?? [] });
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    'lede_status',
    {
      title: 'LEDE – läge per sajt',
      description: 'Sammanfattar öppna insatser per sajt och prioritet – vad som väntar på åtgärd i LEDE.',
      inputSchema: {},
    },
    async () => {
      try {
        const s = db();
        const [{ data: sites }, { data: ins, error }] = await Promise.all([
          s.from('websites').select('id, name').limit(500),
          s.from('insights').select('website_id, priority').eq('status', 'open').limit(5000),
        ]);
        if (error) throw error;
        const nameOf = new Map((sites ?? []).map((w) => [w.id as string, w.name as string]));
        const agg = new Map<string, { open: number; hog: number; medel: number; lag: number }>();
        for (const r of ins ?? []) {
          const k = r.website_id as string;
          const c = agg.get(k) ?? { open: 0, hog: 0, medel: 0, lag: 0 };
          c.open += 1;
          const p = r.priority as 'hog' | 'medel' | 'lag';
          if (p === 'hog' || p === 'medel' || p === 'lag') c[p] += 1;
          agg.set(k, c);
        }
        return textResult(
          [...agg.entries()]
            .map(([id, c]) => ({ site: nameOf.get(id) ?? id, ...c }))
            .sort((a, b) => b.hog - a.hog || b.open - a.open),
        );
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    'lede_refresh',
    {
      title: 'LEDE – räkna om insikter (kräver confirm)',
      description:
        'Triggar LEDE att läsa om NeCom Data och räkna om insatslistan för alla kopplade sajter. Skrivande – kräver confirm=true och Linus ja.',
      inputSchema: { confirm: z.boolean().optional().describe('Måste vara true för att köra.') },
    },
    async ({ confirm }) => {
      try {
        if (!confirm) throw new Error('Skrivande åtgärd: sätt confirm=true och be Linus om ja först.');
        const base = (process.env.LEDE_URL ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
        const token = process.env.LEDE_CRON_SECRET;
        if (!token) throw new Error('LEDE_CRON_SECRET saknas i serverns env.');
        const res = await fetch(`${base}/api/insights/refresh?token=${encodeURIComponent(token)}`, { method: 'GET' });
        const body = await res.text();
        if (!res.ok) throw new Error(`LEDE svarade ${res.status}: ${body.slice(0, 200)}`);
        return textResult({ ok: true, result: JSON.parse(body) });
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    'lede_set_insight',
    {
      title: 'LEDE – markera en insats (kräver confirm)',
      description: 'Sätter status på ett insatskort (open/doing/done/dismissed). Skrivande – kräver confirm=true.',
      inputSchema: {
        id: z.string().describe('Insatskortets id (från lede_insights).'),
        status: z.enum(['open', 'doing', 'done', 'dismissed']),
        confirm: z.boolean().optional(),
      },
    },
    async ({ id, status, confirm }) => {
      try {
        if (!confirm) throw new Error('Skrivande åtgärd: sätt confirm=true och be Linus om ja först.');
        const { error } = await db().from('insights').update({ status, updated_at: new Date().toISOString() }).eq('id', id);
        if (error) throw error;
        return textResult({ ok: true, id, status });
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    'lede_audit',
    {
      title: 'LEDE – granska en sida (gratis, inga ändringar)',
      description:
        'Kör on-page-granskningen på en befintlig sida och returnerar poäng (0–100) och problem. Skriver INTE om och publicerar inget – ren rapport.',
      inputSchema: {
        site: z.string().describe('Sajtens namn, domän eller id.'),
        url: z.string().describe('Sidans fullständiga URL att granska.'),
      },
    },
    async ({ site, url }) => {
      try {
        const base = (process.env.LEDE_URL ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
        const token = process.env.LEDE_CRON_SECRET;
        if (!token) throw new Error('LEDE_CRON_SECRET saknas i serverns env.');
        const res = await fetch(`${base}/api/sites/audit`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token, site, url }),
        });
        const body = await res.text();
        if (!res.ok) throw new Error(`LEDE svarade ${res.status}: ${body.slice(0, 200)}`);
        return textResult(JSON.parse(body));
      } catch (e) {
        return errorResult(e);
      }
    },
  );
}
