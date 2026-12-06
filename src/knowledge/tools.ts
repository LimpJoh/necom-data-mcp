/**
 * NeCom Knowledge Core: källmärkt, read-only kunskapsbas om bolag, varumärken, produkter, system och projekt.
 * Monteras read-only i containern (default /app/knowledge/current → releases/<version>).
 * Inga skrivverktyg: ändringar görs genom att släppa en ny release och peka om current.
 * Källmärkning (source_label, externally_verified, confidence, status) skickas alltid med oförändrad.
 */
import { z } from 'zod';
import fs from 'node:fs';
import path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { textResult, errorResult } from '../util.js';

const ROOT = path.resolve(process.env.NECOM_KNOWLEDGE_DIR || '/app/knowledge/current');
const WARNING =
  'Historiskt, källmärkt underlag (externally_verified=false). Bevara märkningen [sagt]/[härlett]/[osäker]/[saknas]/[konflikt] när du återger. Verifiera aktuella driftsiffror, ägarförhållanden och status i källsystemen (sales_*, ga4_*, journal m.fl.) innan beslut.';

type Json = Record<string, unknown>;
interface Entity extends Json { id: string; name?: string; type?: string; aliases?: string[]; summary?: string }
interface Fact extends Json { id: string; entity_id: string; predicate: string; value: unknown }
interface KB {
  root: string;
  version: string;
  registry: { metadata?: Json; entities: Entity[] };
  facts: Fact[];
  conflicts: Json[];
  tasks: Json[];
  manifest: { files?: { entity_id: string; path: string }[] } & Json;
  docs: Map<string, string>; // relativ sökväg → absolut sökväg (endast .md inom roten)
}

let cache: KB | null = null;
let cacheKey = '';

function walkMd(dir: string, root: string, out: Map<string, string>): void {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name.startsWith('.')) continue;
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) walkMd(abs, root, out);
    else if (ent.isFile() && ent.name.endsWith('.md')) out.set(path.relative(root, abs).split(path.sep).join('/'), abs);
  }
}

function load(): KB {
  const real = fs.realpathSync(ROOT); // följer current → releases/x.y.z
  const key = `${real}:${fs.statSync(path.join(real, 'facts.jsonl')).mtimeMs}:${fs.statSync(path.join(real, 'registry.json')).mtimeMs}`;
  if (cache && key === cacheKey) return cache;
  const readJSON = <T>(f: string): T => JSON.parse(fs.readFileSync(path.join(real, f), 'utf8')) as T;
  const facts = fs
    .readFileSync(path.join(real, 'facts.jsonl'), 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Fact);
  const manifest = readJSON<KB['manifest']>('manifest.json');
  const docs = new Map<string, string>();
  walkMd(real, real, docs);
  cache = {
    root: real,
    version: String(manifest.version ?? path.basename(real)),
    registry: readJSON<KB['registry']>('registry.json'),
    facts,
    conflicts: readJSON<Json[]>('conflicts.json'),
    tasks: readJSON<Json[]>('open_tasks.json'),
    manifest,
    docs,
  };
  cacheKey = key;
  return cache;
}

export function knowledgeAvailable(): boolean {
  try {
    load();
    return true;
  } catch {
    return false;
  }
}

const norm = (s: string) => s.toLocaleLowerCase('sv');
const terms = (q: string) => norm(q).split(/\s+/).filter((t) => t.length > 1);
const score = (ts: string[], hay: string) => {
  const h = norm(hay);
  return ts.reduce((a, t) => a + (h.includes(t) ? 1 : 0), 0);
};
const refersTo = (o: Json, id: string) =>
  o.entity_id === id || (Array.isArray(o.entity_ids) && (o.entity_ids as unknown[]).includes(id));

function findEntity(kb: KB, idOrName: string): Entity | undefined {
  const q = norm(idOrName.trim());
  return (
    kb.registry.entities.find((e) => norm(e.id) === q) ??
    kb.registry.entities.find((e) => norm(e.name ?? '') === q || (e.aliases ?? []).some((a) => norm(a) === q))
  );
}

function entityDocPath(kb: KB, id: string): string | null {
  return kb.manifest.files?.find((f) => f.entity_id === id)?.path ?? null;
}

function readDoc(kb: KB, rel: string): string {
  const abs = kb.docs.get(rel.replace(/^\.?\//, ''));
  if (!abs) throw new Error(`Okänt dokument: ${rel}. Se knowledge_overview för tillgängliga dokument.`);
  const text = fs.readFileSync(abs, 'utf8');
  return text.length > 60_000 ? text.slice(0, 60_000) + '\n\n[… avkortat]' : text;
}

export function registerKnowledgeTools(server: McpServer): void {
  server.registerTool(
    'knowledge_overview',
    {
      title: 'NeCom Knowledge Core – översikt (läs först)',
      description:
        'Source of truth-underlag om NeCom: bolag, personer (arbetsrelaterat), varumärken, produkter, system, utrustning och projekt. Returnerar version, regler för källmärkning, agentregler, antal per typ, alla entiteter (id, namn, typ, status) och listan över dokument. Anropa först när du behöver bolags- eller projektkontext.',
      inputSchema: { include_instructions: z.boolean().optional().describe('Ta med agents/SYSTEM_INSTRUCTIONS.md och security/handling.md i sin helhet (default true).') },
    },
    async ({ include_instructions }) => {
      try {
        const kb = load();
        const byType: Record<string, number> = {};
        for (const e of kb.registry.entities) byType[e.type ?? 'okänd'] = (byType[e.type ?? 'okänd'] ?? 0) + 1;
        const withText = include_instructions !== false;
        return textResult({
          source: 'NeCom Knowledge Core',
          version: kb.version,
          metadata: kb.registry.metadata ?? null,
          warning: WARNING,
          counts: { entities: kb.registry.entities.length, facts: kb.facts.length, conflicts: kb.conflicts.length, open_tasks: kb.tasks.length, by_type: byType },
          entities: kb.registry.entities.map((e) => ({ id: e.id, name: e.name, type: e.type, status: e.status, aliases: e.aliases })),
          documents: [...kb.docs.keys()].sort(),
          ...(withText && kb.docs.has('agents/SYSTEM_INSTRUCTIONS.md') ? { agent_instructions: readDoc(kb, 'agents/SYSTEM_INSTRUCTIONS.md') } : {}),
          ...(withText && kb.docs.has('security/handling.md') ? { security_policy: readDoc(kb, 'security/handling.md') } : {}),
        });
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    'knowledge_search',
    {
      title: 'Sök i NeCom Knowledge Core',
      description:
        'Fritextsökning över entiteter (namn, alias, sammanfattning) och faktaposter (predikat, värde, not). Returnerar träffar med full källmärkning (source_label, externally_verified, confidence, status). Filtrera på entity_id, typ eller source_label.',
      inputSchema: {
        query: z.string().min(2),
        entity_id: z.string().optional(),
        entity_type: z.string().optional().describe('legal_entity, person, brand, product, system, equipment, project, association'),
        source_label: z.enum(['sagt', 'härlett', 'osäker', 'saknas', 'konflikt']).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
    },
    async ({ query, entity_id, entity_type, source_label, limit }) => {
      try {
        const kb = load();
        const ts = terms(query);
        if (!ts.length) throw new Error('Sökningen måste innehålla minst ett ord med två tecken.');
        const typeOf = new Map(kb.registry.entities.map((e) => [e.id, e.type]));
        const entities = kb.registry.entities
          .filter((e) => (!entity_id || e.id === entity_id) && (!entity_type || e.type === entity_type))
          .map((e) => ({ e, s: score(ts, [e.id, e.name ?? '', (e.aliases ?? []).join(' '), e.summary ?? ''].join(' ')) }))
          .filter((x) => x.s > 0)
          .sort((a, b) => b.s - a.s)
          .slice(0, 20)
          .map((x) => x.e);
        const facts = kb.facts
          .filter((f) => (!entity_id || f.entity_id === entity_id) && (!entity_type || typeOf.get(f.entity_id) === entity_type) && (!source_label || f.source_label === source_label))
          .map((f) => ({ f, s: score(ts, [f.entity_id, f.predicate, JSON.stringify(f.value), String(f.note ?? '')].join(' ')) }))
          .filter((x) => x.s > 0)
          .sort((a, b) => b.s - a.s)
          .slice(0, limit ?? 30)
          .map((x) => x.f);
        return textResult({ query, version: kb.version, warning: WARNING, entities, facts });
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    'knowledge_entity',
    {
      title: 'Hämta en entitet med alla fakta',
      description:
        'Allt om en entitet: registerpost, alla faktaposter, konflikter, öppna uppgifter och profiltexten (Markdown). Ange id (t.ex. "org:necom", "brand:barr", "system:paperclip") eller exakt namn/alias.',
      inputSchema: { id: z.string().min(2).max(120), include_document: z.boolean().optional().describe('Default true.') },
    },
    async ({ id, include_document }) => {
      try {
        const kb = load();
        const ent = findEntity(kb, id);
        if (!ent) throw new Error(`Ingen entitet "${id}". Använd knowledge_overview eller knowledge_search.`);
        const doc = entityDocPath(kb, ent.id);
        return textResult({
          version: kb.version,
          warning: WARNING,
          entity: ent,
          owner: ent.owner_entity_id ? kb.registry.entities.find((e) => e.id === ent.owner_entity_id) ?? null : null,
          owned: kb.registry.entities.filter((e) => e.owner_entity_id === ent.id).map((e) => ({ id: e.id, name: e.name, type: e.type })),
          facts: kb.facts.filter((f) => f.entity_id === ent.id),
          conflicts: kb.conflicts.filter((c) => refersTo(c, ent.id)),
          open_tasks: kb.tasks.filter((t) => refersTo(t, ent.id)),
          document_path: doc,
          ...(include_document !== false && doc && kb.docs.has(doc) ? { document: readDoc(kb, doc) } : {}),
        });
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    'knowledge_document',
    {
      title: 'Läs ett dokument i kunskapsbasen',
      description:
        'Läser ett Markdown-dokument ur kunskapsbasen, t.ex. "MASTER_REPORT.md", "analysis/strategy.md", "operations/working_principles.md", "agents/growth-01.md", "agents/PAPERCLIP_IMPORT.md". Endast dokument som listas i knowledge_overview går att läsa.',
      inputSchema: { path: z.string().min(3).max(200) },
    },
    async ({ path: rel }) => {
      try {
        const kb = load();
        return textResult({ version: kb.version, path: rel, warning: WARNING, content: readDoc(kb, rel) });
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    'knowledge_tasks',
    {
      title: 'Öppna uppgifter i kunskapsbasen',
      description: 'Öppna punkter (verifieringar, beslut, byggen) med prioritet P0–P3. Filtrera på entity_id eller prioritet.',
      inputSchema: { entity_id: z.string().optional(), priority: z.string().optional().describe('t.ex. P0') },
    },
    async ({ entity_id, priority }) => {
      try {
        const kb = load();
        const tasks = kb.tasks.filter((t) => (!entity_id || refersTo(t, entity_id)) && (!priority || t.priority === priority));
        return textResult({ version: kb.version, count: tasks.length, tasks });
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.registerTool(
    'knowledge_conflicts',
    {
      title: 'Olösta motsägelser i kunskapsbasen',
      description: 'Uppgifter där flera versioner finns (t.ex. juridisk placering, bolagsnamn). Visa båda utsagorna och be om primärkälla – välj inte själv.',
      inputSchema: { entity_id: z.string().optional() },
    },
    async ({ entity_id }) => {
      try {
        const kb = load();
        const conflicts = kb.conflicts.filter((c) => !entity_id || refersTo(c, entity_id));
        return textResult({ version: kb.version, count: conflicts.length, conflicts });
      } catch (e) {
        return errorResult(e);
      }
    },
  );
}
