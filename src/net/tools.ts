/**
 * Hemnätet – styr Linus hemnätverk (EdgeRouter X + UniFi) via konsolen på unifi.necom.se/all.
 *
 * Säkerhet:
 *  - Konsolens service-token läses från src/net/token.ts (gitignorerad, finns bara på servern)
 *    eller env NET_API_TOKEN. Saknas den registreras inga verktyg.
 *  - Skrivande verktyg kräver confirm=true och loggas i journalen. Konsolen loggar också allt i sin egen audit.
 */
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { textResult, errorResult } from '../util.js';
import { appendJournal } from '../journal.js';

const BASE = process.env.NET_API_URL ?? 'https://unifi.necom.se/all/api';
let TOKEN = process.env.NET_API_TOKEN ?? '';

async function loadToken(): Promise<void> {
  if (TOKEN) return;
  try {
    const spec = './token.js';
    const mod = (await import(spec)) as { NET_API_TOKEN?: string };
    TOKEN = mod.NET_API_TOKEN ?? '';
  } catch {
    /* ingen token – verktygen svarar med fel */
  }
}

async function api<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  await loadToken();
  if (!TOKEN) throw new Error('Hemnätet-token saknas på servern (src/net/token.ts).');
  const res = await fetch(BASE + path, {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, 'X-HN': '1', 'X-HN-Actor': 'Claude (MCP)', 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let json: unknown = null;
  try { json = JSON.parse(text); } catch { /* text */ }
  if (!res.ok) throw new Error(`Hemnätet ${res.status}: ${(json as { error?: string } | null)?.error ?? text.slice(0, 200)}`);
  return json as T;
}

function needConfirm(confirm: boolean | undefined, what: string): void {
  if (!confirm) throw new Error(`Ändring (${what}) kräver confirm=true. Beskriv för Linus vad som händer och be om ja först.`);
}

async function log(title: string, detail: unknown): Promise<void> {
  await appendJournal({ brand: 'platform', type: 'change', title: `hemnätet: ${title}`, detail: JSON.stringify(detail).slice(0, 2000), source: 'net_tools' }).catch(() => undefined);
}

type Dev = { mac: string; name: string; dhcp: string; ip: string; vendor: string; private: boolean; owner: string; tags: string[]; schedule: string | null; online: boolean; via: string; band: string; signal: number | null; blocked: boolean; probe?: string; notes: string; first_seen?: number };
type State = { router: { fresh: boolean; wan?: { ip: string; up: boolean }; rates?: { wanRx: number; wanTx: number } | null; version?: string; model?: string; lastSeen?: number; appliedHash?: string; wantHash?: string } | null; unifi: { ok: boolean; error?: string; aps: { name: string; state: number; clients: number; version: string; upgradable: boolean }[] }; devices: Dev[]; schedules: { id: string; name: string; windows: { days: number[]; from: string; to: string }[] }[] };

const compact = (d: Dev, st: State) => ({
  mac: d.mac, namn: d.name || null, säger: d.dhcp || null, ip: d.ip, tillverkare: d.private ? 'privat MAC' : d.vendor || null,
  ägare: d.owner || null, taggar: d.tags, schema: d.schedule ? st.schedules.find((s) => s.id === d.schedule)?.name ?? d.schedule : null,
  online: d.online, via: d.via || null, band: d.band || null, signal_dbm: d.signal, blockerad: d.blocked, avläst: d.probe || null, anteckning: d.notes || null,
});

export function registerNetTools(server: McpServer): void {
  server.registerTool(
    'net_status',
    { title: 'Hemnätet – status', description: 'Linus hemnätverk: internet uppe/nere, WAN-IP, trafik nu, routerns version och synk, AP:er och antal enheter online/okända.', inputSchema: {} },
    async () => {
      try {
        const st = await api<State>('GET', '/state');
        const r = st.router;
        return textResult({
          internet: r?.fresh ? (r.wan?.up ? 'uppe' : 'nere') : 'okänt (routern har inte rapporterat)',
          wan_ip: r?.wan?.ip ?? null,
          trafik_mbit: r?.rates ? { ner: +(r.rates.wanRx / 1e6).toFixed(1), upp: +(r.rates.wanTx / 1e6).toFixed(1) } : null,
          router: r ? { modell: r.model, version: r.version, senast_hörd: r.lastSeen ? new Date(r.lastSeen).toISOString() : null, scheman_synkade: r.appliedHash === r.wantHash } : null,
          unifi: st.unifi.ok ? st.unifi.aps.map((a) => ({ namn: a.name, online: a.state === 1, klienter: a.clients, firmware: a.version, uppdatering_finns: a.upgradable })) : { fel: st.unifi.error },
          enheter_online: st.devices.filter((d) => d.online).length,
          okända_online: st.devices.filter((d) => d.online && !d.name).length,
          scheman: st.schedules.length,
        });
      } catch (e) { return errorResult(e); }
    },
  );

  server.registerTool(
    'net_devices',
    {
      title: 'Hemnätet – enheter',
      description: 'Lista/sök enheter i hemnätet. filter: alla | online | okanda | schema | blockerade | Linus | Familj | Gemensamt | IoT. query matchar namn, IP, MAC, tillverkare, taggar och avläst info.',
      inputSchema: { filter: z.string().optional(), query: z.string().optional(), limit: z.number().int().min(1).max(200).optional() },
    },
    async ({ filter, query, limit }) => {
      try {
        const st = await api<State>('GET', '/state');
        const q = (query ?? '').toLowerCase();
        const f = filter ?? 'alla';
        const list = st.devices.filter((d) => {
          if (f === 'online' && !d.online) return false;
          if (f === 'okanda' && d.name) return false;
          if (f === 'schema' && !d.schedule) return false;
          if (f === 'blockerade' && !d.blocked) return false;
          if (['Linus', 'Familj', 'Gemensamt', 'IoT'].includes(f) && d.owner !== f) return false;
          return !q || [d.name, d.dhcp, d.ip, d.mac, d.vendor, d.owner, ...(d.tags ?? []), d.probe ?? ''].join(' ').toLowerCase().includes(q);
        }).sort((a, b) => Number(b.online) - Number(a.online));
        return textResult({ antal: list.length, enheter: list.slice(0, limit ?? 60).map((d) => compact(d, st)) });
      } catch (e) { return errorResult(e); }
    },
  );

  server.registerTool(
    'net_device_update',
    {
      title: 'Hemnätet – ändra enhet',
      description: 'Sätt internt namn, ägare (Linus/Familj/Gemensamt/IoT), taggar, schema (namn eller id, null = alltid på) eller anteckning. Skicka bara fälten som ska ändras. Kräver confirm=true.',
      inputSchema: { mac: z.string(), name: z.string().optional(), owner: z.enum(['', 'Linus', 'Familj', 'Gemensamt', 'IoT']).optional(), tags: z.array(z.string()).optional(), schedule: z.string().nullable().optional(), notes: z.string().optional(), confirm: z.boolean().optional() },
    },
    async ({ mac, name, owner, tags, schedule, notes, confirm }) => {
      try {
        needConfirm(confirm, `ändra ${mac}`);
        const st = await api<State>('GET', '/state');
        const d = st.devices.find((x) => x.mac === mac.toLowerCase().replace(/-/g, ':'));
        if (!d) throw new Error(`Okänd MAC ${mac}`);
        let sched = d.schedule;
        if (schedule !== undefined) sched = schedule === null || schedule === '' ? null : st.schedules.find((s) => s.id === schedule || s.name.toLowerCase() === schedule.toLowerCase())?.id ?? (() => { throw new Error(`Okänt schema "${schedule}"`); })();
        const body = { name: name ?? d.name, owner: owner ?? d.owner, tags: tags ?? d.tags, schedule: sched, notes: notes ?? d.notes };
        await api('PATCH', `/devices/${d.mac}`, body);
        await log(`enhet ${d.mac} ändrad`, body);
        return textResult({ ok: true, enhet: d.mac, ...body, kommentar: schedule !== undefined ? 'Schemat når routern inom en minut.' : undefined });
      } catch (e) { return errorResult(e); }
    },
  );

  server.registerTool(
    'net_device_action',
    {
      title: 'Hemnätet – åtgärd på enhet',
      description: 'block / unblock / reconnect (WiFi via UniFi), pause (koppla bort i minutes, default 2 – för att hitta vad det är), identify (routern frågar ut enheten om namn/modell), show (öppnar YouTube om det är en TV/Chromecast). Kräver confirm=true för block/unblock/pause.',
      inputSchema: { mac: z.string(), action: z.enum(['block', 'unblock', 'reconnect', 'pause', 'identify', 'show']), minutes: z.number().int().min(1).max(240).optional(), confirm: z.boolean().optional() },
    },
    async ({ mac, action, minutes, confirm }) => {
      try {
        if (['block', 'unblock', 'pause'].includes(action)) needConfirm(confirm, `${action} ${mac}`);
        const m = mac.toLowerCase().replace(/-/g, ':');
        const r = await api('POST', `/devices/${m}/${action}`, action === 'pause' ? { minutes: minutes ?? 2 } : {});
        await log(`${action} ${m}`, { minutes });
        return textResult(r);
      } catch (e) { return errorResult(e); }
    },
  );

  server.registerTool(
    'net_schedules',
    { title: 'Hemnätet – scheman', description: 'Lista scheman. windows: days 0=mån..6=sön, from/to HH:MM = internet AV under fönstret (kan gå över midnatt). Visar vilka enheter som har schemat.', inputSchema: {} },
    async () => {
      try {
        const st = await api<State>('GET', '/state');
        return textResult(st.schedules.map((s) => ({ ...s, enheter: st.devices.filter((d) => d.schedule === s.id).map((d) => d.name || d.mac) })));
      } catch (e) { return errorResult(e); }
    },
  );

  server.registerTool(
    'net_schedule_save',
    {
      title: 'Hemnätet – spara schema',
      description: 'Skapa (utan id) eller ändra (med id) ett schema. windows: [{days:[0..6], from:"21:30", to:"06:30"}] = internet AV. Kräver confirm=true.',
      inputSchema: { id: z.string().optional(), name: z.string().optional(), windows: z.array(z.object({ days: z.array(z.number().int().min(0).max(6)), from: z.string(), to: z.string() })).optional(), confirm: z.boolean().optional() },
    },
    async ({ id, name, windows, confirm }) => {
      try {
        needConfirm(confirm, id ? `ändra schema ${id}` : 'skapa schema');
        const r = id ? await api('PATCH', `/schedules/${id}`, { name, windows }) : await api('POST', '/schedules', { name, windows });
        await log(id ? `schema ${id} ändrat` : 'schema skapat', { name, windows });
        return textResult(r);
      } catch (e) { return errorResult(e); }
    },
  );
}
