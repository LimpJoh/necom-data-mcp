/**
 * IG Flow: åtgärdskö för Instagram (desktop-appen "IG Flow").
 * Claude lägger till uppgifter med igflow_add (t.ex. morgonrapporten), Linus betar av dem i appen,
 * appen skriver tillbaka status via REST (/igflow, Bearer-nyckel), och Claude läser utfallet med igflow_list.
 * Lagring: data/igflow/<brand>.json (en array per varumärke). Persondata ska aldrig sparas.
 */
import { z } from 'zod';
import express from 'express';
import { promises as fs } from 'node:fs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { config } from './config.js';
import { getBrand } from './brands.js';
import { textResult, errorResult } from './util.js';

export const ACTION_TYPES = ['like', 'comment', 'dm', 'reply', 'approve', 'publish', 'visit'] as const;
export const ACTION_STATUSES = ['todo', 'done', 'skipped', 'approved', 'rejected'] as const;

export interface IgAction {
  id: string;
  created_at: string;
  report_date: string;
  brand: string;
  type: (typeof ACTION_TYPES)[number];
  title: string;
  url?: string | null;
  target?: string | null;
  suggested_text?: string | null;
  reason?: string | null;
  media_url?: string | null;
  scheduled_for?: string | null;
  quota?: number | null;
  priority: number;
  status: (typeof ACTION_STATUSES)[number];
  done_count: number;
  done_at?: string | null;
  note?: string | null;
  account?: string | null;
  source?: string | null;
  media_id?: string | null;
}

// Köer utöver varumärkesregistret (t.ex. Etsy-fliken). Kommaseparerat, standard "etsy".
const EXTRA_BRANDS = (process.env.IGFLOW_EXTRA_BRANDS ?? 'etsy').split(',').map((b) => b.trim().toLowerCase()).filter(Boolean);
function checkBrand(brand: string): void {
  if (EXTRA_BRANDS.includes(brand.toLowerCase())) return;
  getBrand(brand);
}

const dir = () => path.join(config.dataDir, 'igflow');
const safe = (brand: string) => brand.replace(/[^a-z0-9_-]/gi, '_');
const file = (brand: string) => path.join(dir(), `${safe(brand)}.json`);
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Stockholm' });

// Enkel skrivlåsning per varumärke så att appen och Claude inte skriver samtidigt
const locks = new Map<string, Promise<unknown>>();
function withLock<T>(brand: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(brand) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  locks.set(brand, next.catch(() => undefined));
  return next;
}

async function load(brand: string): Promise<IgAction[]> {
  try {
    return JSON.parse(await fs.readFile(file(brand), 'utf8')) as IgAction[];
  } catch {
    return [];
  }
}
async function save(brand: string, items: IgAction[]): Promise<void> {
  await fs.mkdir(dir(), { recursive: true });
  // Behåll 60 dagar
  const cutoff = new Date(Date.now() - 60 * 864e5).toISOString().slice(0, 10);
  const kept = items.filter((a) => a.report_date >= cutoff || a.status === 'todo');
  const tmp = `${file(brand)}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(kept, null, 1));
  await fs.rename(tmp, file(brand));
}

const actionInput = z.object({
  type: z.enum(ACTION_TYPES),
  title: z.string().max(200),
  url: z.string().max(1000).nullish(),
  target: z.string().max(200).nullish(),
  suggested_text: z.string().max(2200).nullish(),
  reason: z.string().max(1000).nullish(),
  media_url: z.string().max(1000).nullish(),
  scheduled_for: z.string().nullish(),
  quota: z.number().int().min(1).max(200).nullish(),
  priority: z.number().int().min(0).max(5).optional(),
  account: z.string().max(80).nullish().describe('Konto i appen: "outlets" (märket), "private" (Linus privata) eller ett handle.'),
  source: z.string().max(80).nullish(),
  media_id: z.string().max(80).nullish(),
  report_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});
type ActionInput = z.infer<typeof actionInput>;

export async function addActions(brand: string, inputs: ActionInput[], source = 'chat'): Promise<IgAction[]> {
  return withLock(brand, async () => {
    const items = await load(brand);
    const created = inputs.map((a): IgAction => ({
      priority: 2,
      ...a,
      id: randomBytes(6).toString('hex'),
      created_at: new Date().toISOString(),
      report_date: a.report_date ?? today(),
      brand,
      status: 'todo',
      done_count: 0,
      source: a.source ?? source,
    }) as IgAction);
    await save(brand, [...items, ...created]);
    return created;
  });
}

const EDITABLE = ['status', 'done_count', 'done_at', 'note', 'suggested_text', 'priority', 'title', 'reason', 'url', 'account'] as const;

export async function updateAction(brand: string, id: string, patch: Partial<IgAction>): Promise<IgAction> {
  return withLock(brand, async () => {
    const items = await load(brand);
    const hit = items.find((a) => a.id === id);
    if (!hit) throw new Error(`Ingen uppgift med id ${id}.`);
    for (const k of EDITABLE) if (k in patch) (hit as any)[k] = (patch as any)[k];
    if (patch.status && patch.status !== 'todo' && !hit.done_at) hit.done_at = new Date().toISOString();
    if (patch.status === 'todo') hit.done_at = null;
    await save(brand, items);
    return hit;
  });
}

export async function listActions(brand: string, opts: { status?: string; since?: string; limit?: number } = {}): Promise<IgAction[]> {
  let all = await load(brand);
  if (opts.status) all = all.filter((a) => a.status === opts.status);
  if (opts.since) all = all.filter((a) => a.report_date >= opts.since! || (a.done_at ?? '').slice(0, 10) >= opts.since!);
  all.sort((a, b) => a.priority - b.priority || a.created_at.localeCompare(b.created_at));
  return opts.limit ? all.slice(0, opts.limit) : all;
}

// ---------- MCP-verktyg ----------
export function registerIgflowTools(server: McpServer): void {
  server.registerTool(
    'igflow_add',
    {
      title: 'Lägg uppgifter i IG Flow-kön',
      description:
        'Skickar Instagram-uppgifter till Linus desktop-app IG Flow. Typer: approve (beslut Linus ska ta), reply/dm/comment (med suggested_text), like (med quota = antal), publish (caption + media_url), visit (länk). ' +
        'priority 0–1 = först. account: "outlets" för märkeskontot, "private" för Linus privata konto. Skriv kommentarer från privata kontot som Linus själv – aldrig som en kund. Appen klickar aldrig själv; Linus gör klicken. Aldrig persondata i fälten utöver offentliga @handles.',
      inputSchema: {
        brand: z.string().describe('Varumärkesnyckel, t.ex. "outlets".'),
        actions: z.array(actionInput).min(1).max(50),
        source: z.string().optional().describe('t.ex. "scheduled:outlets-ig-morgonrapport" eller "chat".'),
      },
    },
    async ({ brand, actions, source }) => {
      try {
        checkBrand(brand);
        const created = await addActions(brand, actions, source ?? 'chat');
        return textResult({ ok: true, added: created.length, ids: created.map((a) => a.id) });
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    'igflow_list',
    {
      title: 'Lista IG Flow-kön och utfall',
      description:
        'Visar uppgifter i IG Flow med status (todo/done/skipped/approved/rejected), done_count, done_at och Linus note (t.ex. kommentar på ett godkännande eller texten han faktiskt skickade). Använd i morgonrapporten för att följa upp gårdagen och undvika dubbletter.',
      inputSchema: {
        brand: z.string(),
        status: z.enum(ACTION_STATUSES).optional(),
        since: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('YYYY-MM-DD (report_date eller done_at).'),
        limit: z.number().int().min(1).max(200).optional(),
      },
    },
    async ({ brand, status, since, limit }) => {
      try {
        checkBrand(brand);
        const items = await listActions(brand, { status, since, limit: limit ?? 100 });
        const summary = items.reduce<Record<string, number>>((acc, a) => ((acc[a.status] = (acc[a.status] ?? 0) + 1), acc), {});
        return textResult({ count: items.length, summary, actions: items });
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    'igflow_update',
    {
      title: 'Ändra en uppgift i IG Flow',
      description: 'Ändra status (t.ex. skipped för inaktuella uppgifter), prioritet, text eller notering på en uppgift.',
      inputSchema: {
        brand: z.string(),
        id: z.string(),
        status: z.enum(ACTION_STATUSES).optional(),
        priority: z.number().int().min(0).max(5).optional(),
        suggested_text: z.string().max(2200).optional(),
        note: z.string().max(1000).optional(),
      },
    },
    async ({ brand, id, ...patch }) => {
      try {
        checkBrand(brand);
        return textResult({ ok: true, action: await updateAction(brand, id, patch as Partial<IgAction>) });
      } catch (e) {
        return errorResult(e);
      }
    },
  );
}

// ---------- REST för desktop-appen ----------
let cachedKey: string | null = null;
async function apiKey(): Promise<string> {
  if (process.env.IGFLOW_API_KEY) return process.env.IGFLOW_API_KEY;
  if (cachedKey) return cachedKey;
  const f = path.join(dir(), 'api_key.txt');
  try {
    cachedKey = (await fs.readFile(f, 'utf8')).trim();
  } catch {
    cachedKey = `igf_${randomBytes(24).toString('base64url')}`;
    await fs.mkdir(dir(), { recursive: true });
    await fs.writeFile(f, cachedKey + '\n', { mode: 0o600 });
  }
  return cachedKey;
}

export function igflowRouter(): express.Router {
  const r = express.Router();
  r.use(express.json({ limit: '1mb' }));
  r.use(async (req, res, next) => {
    const got = (req.header('authorization') ?? '').replace(/^Bearer\s+/i, '');
    const want = await apiKey();
    const ok = got.length === want.length && timingSafeEqual(Buffer.from(got), Buffer.from(want));
    if (!ok) return res.status(401).json({ error: 'Fel eller saknad API-nyckel' });
    next();
  });
  const brandOf = (req: express.Request) => {
    const b = String(req.query.brand ?? req.body?.brand ?? '');
    checkBrand(b);
    return b;
  };
  const fail = (res: express.Response, e: unknown) => res.status(400).json({ error: e instanceof Error ? e.message : String(e) });

  r.get('/actions', async (req, res) => {
    try {
      const days = Math.min(Number(req.query.days ?? 3) || 3, 60);
      const since = new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
      const items = (await listActions(brandOf(req))).filter((a) => a.status === 'todo' || a.report_date >= since || (a.done_at ?? '') >= since);
      res.json(items);
    } catch (e) {
      fail(res, e);
    }
  });
  r.post('/actions', async (req, res) => {
    try {
      const brand = brandOf(req);
      const raw = Array.isArray(req.body) ? req.body : Array.isArray(req.body?.actions) ? req.body.actions : [req.body];
      const parsed = raw.map((a: unknown) => actionInput.parse(a));
      res.json(await addActions(brand, parsed, 'app'));
    } catch (e) {
      fail(res, e);
    }
  });
  r.patch('/actions/:id', async (req, res) => {
    try {
      res.json(await updateAction(brandOf(req), req.params.id, req.body ?? {}));
    } catch (e) {
      fail(res, e);
    }
  });
  return r;
}
