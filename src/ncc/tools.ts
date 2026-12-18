/**
 * NeCom Core Connect (NCC) och @necom/core-next: hur vi jobbar med dem, och vilka versioner som är ute.
 * Texten hämtas live från LimpJoh/necom-wp/docs/NCC.md så att det bara finns en källa.
 */
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { config } from '../config.js';
import { textResult, errorResult } from '../util.js';

const REPO = 'LimpJoh/necom-wp';
const UPDATES = 'https://updates.necom.se/wp';
let cache: { at: number; text: string } | null = null;

async function guide(): Promise<string> {
  if (cache && Date.now() - cache.at < 10 * 60_000) return cache.text;
  const token = config.ops.githubToken;
  const res = await fetch(`https://api.github.com/repos/${REPO}/contents/docs/NCC.md?ref=main`, {
    headers: { Accept: 'application/vnd.github.raw+json', 'User-Agent': 'necom-data-mcp', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`GitHub ${res.status} – kunde inte läsa docs/NCC.md i ${REPO}`);
  cache = { at: Date.now(), text: await res.text() };
  return cache.text;
}

async function getJson(url: string): Promise<Record<string, unknown> | null> {
  try { const r = await fetch(`${url}?t=${Date.now()}`, { signal: AbortSignal.timeout(10_000) }); return r.ok ? ((await r.json()) as Record<string, unknown>) : null; } catch { return null; }
}

async function versions() {
  const [pk, cn, wd] = await Promise.all([getJson(`${UPDATES}/packages.json`), getJson(`${UPDATES}/npm/core-next.json`), getJson(`${UPDATES}/ncc/v1/version.json`)]);
  const p = ((pk?.packages as Record<string, { version?: string }>) || {});
  return {
    necom_core_connect: p['necom-core-connect']?.version ?? null,
    necom_design: p['necom-design']?.version ?? null,
    necom_insights: p['necom-insights']?.version ?? null,
    core_next: cn?.version ?? null,
    core_next_tarball: cn?.tarball ?? null,
    widget: wd?.version ?? null,
    packages_generated: pk?.generated ?? null,
  };
}

export function registerNccTools(server: McpServer): void {
  server.registerTool(
    'ncc_guide',
    {
      title: 'NeCom Core Connect: så jobbar vi (läs före ändring)',
      description:
        'Arbetssättet för NCC (WP-pluginet) och @necom/core-next (Next.js): vem som är master, släpprutiner, spec/, regler och var allt finns. Läs alltid innan något i NCC, core-next eller spec/ ändras, eller innan en beställning till NCC skrivs. Visar också versionerna som är ute just nu.',
      inputSchema: { include_versions: z.boolean().optional() },
    },
    async ({ include_versions }) => {
      try {
        const text = await guide();
        return textResult({ source: `${REPO}/docs/NCC.md`, versions: include_versions === false ? undefined : await versions(), guide: text });
      } catch (e) {
        return errorResult(e);
      }
    },
  );
  server.registerTool(
    'ncc_versions',
    {
      title: 'Versioner ute för NCC, core-next och widgeten',
      description: 'Läser updates.necom.se: senaste NeCom Core Connect, necom-design, necom-insights, @necom/core-next (tarball) och widgetens version. Kontrollera före och efter varje släpp.',
      inputSchema: {},
    },
    async () => {
      try { return textResult(await versions()); } catch (e) { return errorResult(e); }
    },
  );
}
