import { parseHlc } from './hlc';
import type { SyncRow } from './lww';

/**
 * B5 · The lead list's filters and sort, as plain data and pure functions.
 *
 * It lives here rather than in the web app because the mobile list (C4) needs the same rules, and
 * because a query that is plain data can be put in a URL (so it survives a reload), saved as a
 * named view, and tested without a browser. Everything runs over the device's own copy of the
 * leads: the server is not asked.
 */
export interface LeadQuery {
  /** Free text over name, company, interest, phone, email and tags. */
  q: string;
  stages: string[];
  temps: string[];
  sources: string[];
  /** A lead must carry every one of these. */
  tags: string[];
  /** 'any', 'me', or a user id. */
  owner: string;
  /** Which date `from` / `to` apply to. */
  dateField: 'created' | 'updated';
  /** Inclusive, `YYYY-MM-DD`, in the viewer's local time. */
  from: string;
  to: string;
  sort: LeadSortKey;
  dir: 'asc' | 'desc';
}

export const LEAD_SORT_KEYS = ['updated', 'created', 'name', 'value', 'stage', 'temp'] as const;
export type LeadSortKey = (typeof LEAD_SORT_KEYS)[number];

export const EMPTY_LEAD_QUERY: LeadQuery = {
  q: '', stages: [], temps: [], sources: [], tags: [], owner: 'any',
  dateField: 'created', from: '', to: '', sort: 'updated', dir: 'desc',
};

/** The fields a lead row needs for the list. Other fields pass through untouched. */
export type ListableLead = SyncRow & {
  name?: string; company?: string | null; interest?: string | null; phone?: string | null; email?: string | null;
  stage?: string; temp?: string; source?: string | null; tags?: string[]; ownerId?: string; valueMinor?: number;
};

/**
 * Rows carry no created/updated columns on the client; their field clocks do. The earliest clock
 * is when the row was first written, the latest when it last changed. Both are the writer's
 * clock, which the server keeps within a day of its own (A19's skew check).
 */
export function rowTimes(row: SyncRow): { created: number; updated: number } {
  let created = Infinity, updated = 0;
  for (const h of Object.values(row._clocks ?? {})) {
    const w = parseHlc(h).wall;
    if (!Number.isFinite(w)) continue;
    if (w < created) created = w;
    if (w > updated) updated = w;
  }
  return { created: Number.isFinite(created) ? created : 0, updated };
}

const TEMP_RANK: Record<string, number> = { Hot: 0, Warm: 1, Cold: 2 };

/** Local midnight at the start (or, with `end`, the end) of a `YYYY-MM-DD` day; NaN if empty. */
function dayBound(d: string, end: boolean): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return NaN;
  const [y, m, day] = d.split('-').map(Number);
  return end ? new Date(y, m - 1, day, 23, 59, 59, 999).getTime() : new Date(y, m - 1, day).getTime();
}

/**
 * Filters then sorts. `stageOrder` is the tenant's stage list, so "sort by stage" follows the
 * pipeline rather than the alphabet. Ties fall back to name, then id, so the order is stable.
 */
export function applyLeadQuery<T extends ListableLead>(rows: T[], query: LeadQuery, me: string, stageOrder: string[] = []): T[] {
  const q = query.q.trim().toLowerCase();
  const stages = new Set(query.stages), temps = new Set(query.temps), sources = new Set(query.sources);
  const from = dayBound(query.from, false), to = dayBound(query.to, true);
  const owner = query.owner === 'me' ? me : query.owner;
  const times = new Map<string, { created: number; updated: number }>();
  const timeOf = (r: T) => { let t = times.get(r.id); if (!t) { t = rowTimes(r); times.set(r.id, t); } return t; };

  const out = rows.filter((r) => {
    if (r.deletedAt) return false;
    if (stages.size && !stages.has(r.stage ?? '')) return false;
    if (temps.size && !temps.has(r.temp ?? '')) return false;
    if (sources.size && !sources.has(r.source ?? '')) return false;
    if (query.tags.length && !query.tags.every((t) => r.tags?.includes(t))) return false;
    if (owner !== 'any' && r.ownerId !== owner) return false;
    if (!Number.isNaN(from) || !Number.isNaN(to)) {
      const t = timeOf(r)[query.dateField];
      if (!Number.isNaN(from) && t < from) return false;
      if (!Number.isNaN(to) && t > to) return false;
    }
    if (q) {
      const hay = `${r.name ?? ''} ${r.company ?? ''} ${r.interest ?? ''} ${r.phone ?? ''} ${r.email ?? ''} ${(r.tags ?? []).join(' ')}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const stageRank = new Map(stageOrder.map((s, i) => [s, i]));
  const sign = query.dir === 'asc' ? 1 : -1;
  const key = (r: T): number | string => {
    switch (query.sort) {
      case 'name': return (r.name ?? '').toLowerCase();
      case 'value': return r.valueMinor ?? 0;
      case 'stage': return stageRank.get(r.stage ?? '') ?? stageOrder.length;
      case 'temp': return TEMP_RANK[r.temp ?? ''] ?? 9;
      case 'created': return timeOf(r).created;
      default: return timeOf(r).updated;
    }
  };
  const keyed = out.map((r) => ({ r, k: key(r) }));
  keyed.sort((a, b) =>
    (a.k < b.k ? -1 : a.k > b.k ? 1 : 0) * sign
    || (a.r.name ?? '').localeCompare(b.r.name ?? '')
    || (a.r.id < b.r.id ? -1 : a.r.id > b.r.id ? 1 : 0));
  return keyed.map((x) => x.r);
}

// ------------------------------------------------------------------ URL form

const LIST_KEYS = ['stages', 'temps', 'sources', 'tags'] as const;

/** Only what differs from the empty query, so a plain list has a plain URL. */
export function leadQueryToParams(query: LeadQuery): URLSearchParams {
  const p = new URLSearchParams();
  for (const k of LIST_KEYS) if (query[k].length) p.set(k, query[k].join(','));
  for (const k of ['q', 'owner', 'dateField', 'from', 'to', 'sort', 'dir'] as const) {
    if (query[k] !== EMPTY_LEAD_QUERY[k]) p.set(k, query[k]);
  }
  return p;
}

/** Tolerant: unknown or malformed values fall back to the default rather than breaking the list. */
export function leadQueryFromParams(p: URLSearchParams): LeadQuery {
  const list = (k: string) => (p.get(k) ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const pick = <T extends string>(v: string | null, ok: readonly T[], d: T): T => (v && (ok as readonly string[]).includes(v) ? v as T : d);
  const day = (v: string | null) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : '');
  return {
    q: p.get('q') ?? '',
    stages: list('stages'), temps: list('temps'), sources: list('sources'), tags: list('tags'),
    owner: p.get('owner') || 'any',
    dateField: pick(p.get('dateField'), ['created', 'updated'] as const, 'created'),
    from: day(p.get('from')), to: day(p.get('to')),
    sort: pick(p.get('sort'), LEAD_SORT_KEYS, 'updated'),
    dir: pick(p.get('dir'), ['asc', 'desc'] as const, 'desc'),
  };
}

/** How many filters are on, for a "Clear (3)" button. Search and sort do not count. */
export const activeFilterCount = (q: LeadQuery) =>
  q.stages.length + q.temps.length + q.sources.length + q.tags.length + (q.owner !== 'any' ? 1 : 0) + (q.from || q.to ? 1 : 0);
