/**
 * Intern feed för LEDE (Insikter/insatslista). LEDE läser den sammanvävda bilden av
 * GSC + GA4 + Woo här i stället för egna Google-kopplingar. Server-till-server.
 *
 *   GET /insights-feed?site=<domän>&token=<INSIGHTS_FEED_TOKEN>
 *   → { site, brand, gsc:{ totals, queries[], pages[] }, woo:{ products[] }, ga4:{ by_day[] } | null }
 *
 * Token: env INSIGHTS_FEED_TOKEN (delad hemlighet med LEDE:s NECOM_DATA_TOKEN).
 * Returnerar aldrig persondata. Varje källa är inkapslad – en trasig källa nollar bara sitt fält.
 */
import { Router, type Request, type Response } from 'express';
import { brands, type Brand } from '../brands.js';
import { gscQuery } from '../gsc/tools.js';
import { runReport } from '../ga4/tools.js';
import { WooClient } from '../woo/client.js';
import { resolveRange, round } from '../util.js';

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

/** Hittar varumärket som matchar domänen (via URL eller GSC-sajt). */
function brandForDomain(domain: string): Brand | undefined {
  return brands().find((b) => {
    if (b.url && toDomain(b.url) === domain) return true;
    if (b.gscSite) {
      const g = b.gscSite.replace(/^sc-domain:/, '').replace(/^https?:\/\//, '');
      return toDomain(g) === domain;
    }
    return false;
  });
}

type FeedRow = { key: string; clicks: number; impressions: number; ctr_pct: number; position: number };

async function gscPart(b: Brand) {
  const empty = { totals: { clicks: 0, impressions: 0, ctr_pct: 0, position: 0 }, queries: [] as FeedRow[], pages: [] as FeedRow[], appearance: [] as FeedRow[] };
  if (!b.gscSite) return empty;
  const site = b.gscSite;
  const r = resolveRange('28d');
  const base = { startDate: r.since, endDate: r.until, dataState: 'all' as const };
  const map = (rows: Awaited<ReturnType<typeof gscQuery>>): FeedRow[] =>
    rows.map((x) => ({ key: x.keys[0], clicks: x.clicks, impressions: x.impressions, ctr_pct: round(x.ctr * 100), position: round(x.position, 1) }));

  // searchAppearance kan inte kombineras med andra dimensioner – egen query, egen felhantering
  // (så ett ev. fel här inte nollar queries/pages). Google AI-ytor dyker upp här när de exponeras.
  const appearance = gscQuery(site, { ...base, dimensions: ['searchAppearance'], rowLimit: 50 })
    .then(map)
    .catch(() => [] as FeedRow[]);

  try {
    const [totalsRows, queryRows, pageRows, appearanceRows] = await Promise.all([
      gscQuery(site, base),
      gscQuery(site, { ...base, dimensions: ['query'], rowLimit: 100 }),
      gscQuery(site, { ...base, dimensions: ['page'], rowLimit: 100 }),
      appearance,
    ]);
    const t = totalsRows[0];
    return {
      totals: t ? { clicks: t.clicks, impressions: t.impressions, ctr_pct: round(t.ctr * 100), position: round(t.position, 1) } : empty.totals,
      queries: map(queryRows),
      pages: map(pageRows),
      appearance: appearanceRows,
    };
  } catch (e) {
    console.warn(`[insights-feed] GSC-fel för ${b.key}: ${e instanceof Error ? e.message : e}`);
    return empty;
  }
}

async function wooPart(b: Brand) {
  if (!b.woo || !b.url) return { products: [] as { name: string; items_sold: number; net_revenue: number; orders: number }[] };
  const store = { key: b.key, name: b.name, url: b.url, user: b.woo.user, appPassword: b.woo.appPassword, ga4Property: b.ga4Property };
  const client = new WooClient(store);
  const r = resolveRange('30d');
  try {
    const { data } = await client.get<{ product_id: number; items_sold: number; net_revenue: number; orders_count: number; extended_info?: { name?: string } }[]>(
      'wc-analytics',
      'reports/products',
      { after: `${r.since}T00:00:00`, before: `${r.until}T23:59:59`, per_page: 20, orderby: 'net_revenue', order: 'desc', extended_info: 'true' },
    );
    return {
      products: data.map((p) => ({ name: p.extended_info?.name ?? `#${p.product_id}`, items_sold: p.items_sold, net_revenue: round(p.net_revenue), orders: p.orders_count })),
    };
  } catch {
    try {
      const orders = await client.orders(r.since, r.until, ['completed', 'processing']);
      const m = new Map<number, { name: string; items: number; revenue: number; orders: Set<number> }>();
      for (const o of orders)
        for (const li of o.line_items) {
          const cur = m.get(li.product_id) ?? { name: li.name, items: 0, revenue: 0, orders: new Set<number>() };
          cur.items += li.quantity;
          cur.revenue += Number(li.total);
          cur.orders.add(o.id);
          m.set(li.product_id, cur);
        }
      const rows = [...m.values()].map((v) => ({ name: v.name, items_sold: v.items, net_revenue: round(v.revenue), orders: v.orders.size }));
      rows.sort((a, b2) => b2.net_revenue - a.net_revenue);
      return { products: rows.slice(0, 20) };
    } catch (e) {
      console.warn(`[insights-feed] Woo-fel för ${b.key}: ${e instanceof Error ? e.message : e}`);
      return { products: [] };
    }
  }
}

async function ga4Part(b: Brand) {
  if (!b.ga4Property) return null;
  const r = resolveRange('30d');
  try {
    const rep = await runReport(b.key, r.since, r.until, ['date'], ['sessions', 'ecommercePurchases', 'purchaseRevenue'], 400);
    const by_day = rep.rows
      .map((x) => ({ date: String(x.date), sessions: Number(x.sessions), purchases: Number(x.ecommercePurchases), revenue: round(Number(x.purchaseRevenue)) }))
      .sort((a, b2) => a.date.localeCompare(b2.date));
    return { by_day };
  } catch (e) {
    console.warn(`[insights-feed] GA4-fel för ${b.key}: ${e instanceof Error ? e.message : e}`);
    return null;
  }
}

async function handler(req: Request, res: Response): Promise<void> {
  const token = process.env.INSIGHTS_FEED_TOKEN;
  if (!token) {
    res.status(503).json({ error: 'INSIGHTS_FEED_TOKEN är inte satt på servern.' });
    return;
  }
  const given = String(req.query.token ?? '');
  // Konstanttidsjämförelse (undvik timing-läckage).
  if (given.length !== token.length || !safeEqual(given, token)) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  const domain = toDomain(String(req.query.site ?? ''));
  if (!domain) {
    res.status(400).json({ error: 'site krävs (domän, t.ex. outlets.se).' });
    return;
  }
  const brand = brandForDomain(domain);
  if (!brand) {
    res.status(404).json({ error: `Ingen match för "${domain}". Kontrollera att varumärket har URL eller GSC-sajt satt.` });
    return;
  }
  const [gsc, woo, ga4] = await Promise.all([gscPart(brand), wooPart(brand), ga4Part(brand)]);
  res.json({ site: domain, brand: brand.key, gsc, woo, ga4 });
}

function safeEqual(a: string, b: string): boolean {
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function insightsFeedRouter(): Router {
  const r = Router();
  r.get('/insights-feed', (req, res) => void handler(req, res));
  return r;
}
