/* Målgrupps-feed för LEDE: GA4-demografi per sajt (ålder × kön, enhet, land) med
   sessioner/köp/intäkt. Samma token som insights-feed. Server-till-server, ingen persondata. */
import { Router, type Request, type Response } from 'express';
import { brands, type Brand } from '../brands.js';
import { runReport } from '../ga4/tools.js';
import { round } from '../util.js';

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

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const METRICS = ['sessions', 'ecommercePurchases', 'purchaseRevenue'];

async function dims(property: string, since: string, dimensions: string[], map: (r: Record<string, string | number>) => Record<string, unknown>) {
  try {
    const rep = await runReport(property, since, new Date().toISOString().slice(0, 10), dimensions, METRICS, 100, 'sessions');
    return rep.rows.map((r) => ({ ...map(r), sessions: Number(r.sessions), purchases: Number(r.ecommercePurchases), revenue: round(Number(r.purchaseRevenue)) }));
  } catch {
    return [];
  }
}

async function handler(req: Request, res: Response): Promise<void> {
  const token = process.env.INSIGHTS_FEED_TOKEN;
  if (!token) {
    res.status(503).json({ error: 'INSIGHTS_FEED_TOKEN är inte satt.' });
    return;
  }
  const given = String(req.query.token ?? '');
  if (!safeEqual(given, token)) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  const domain = toDomain(String(req.query.site ?? ''));
  if (!domain) {
    res.status(400).json({ error: 'site krävs' });
    return;
  }
  const brand = brandForDomain(domain);
  if (!brand) {
    res.status(404).json({ error: `ingen match för "${domain}"` });
    return;
  }
  if (!brand.ga4Property) {
    res.json({ site: domain, brand: brand.key, ga4: null });
    return;
  }
  const since = new Date(Date.now() - 90 * 86_400_000).toISOString().slice(0, 10);
  const [ageGender, device, country] = await Promise.all([
    dims(brand.key, since, ['userAgeBracket', 'userGender'], (r) => ({ age: r.userAgeBracket, gender: r.userGender })),
    dims(brand.key, since, ['deviceCategory'], (r) => ({ device: r.deviceCategory })),
    dims(brand.key, since, ['country'], (r) => ({ country: r.country })),
  ]);
  res.json({ site: domain, brand: brand.key, ga4: { age_gender: ageGender, device, country: country.slice(0, 15) } });
}

export function audienceFeedRouter(): Router {
  const r = Router();
  r.get('/audience-feed', (req, res) => void handler(req, res));
  return r;
}
