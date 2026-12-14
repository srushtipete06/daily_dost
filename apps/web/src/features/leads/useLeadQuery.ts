import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { EMPTY_LEAD_QUERY, leadQueryFromParams, leadQueryToParams, type LeadQuery } from '@simplecrm/shared';
import { useSession } from '../../app/session-context';

/** Keys of the URL that belong to the lead query; everything else (`lead`, …) is left alone. */
const QUERY_KEYS = [...leadQueryToParams({
  ...EMPTY_LEAD_QUERY, q: 'x', stages: ['x'], temps: ['x'], sources: ['x'], tags: ['x'], owner: 'x',
  dateField: 'updated', from: '2000-01-01', to: '2000-01-01', sort: 'name', dir: 'asc',
}).keys()];

const lastKey = (userId: string) => `simplecrm.leads.last.${userId}`;
const viewsKey = (userId: string) => `simplecrm.leads.views.${userId}`;

const read = <T,>(k: string, d: T): T => { try { return JSON.parse(localStorage.getItem(k) ?? 'null') ?? d; } catch { return d; } };

/**
 * B5 · The lead list's query lives in the URL, so a reload, a bookmark or a shared link shows the
 * same list. Coming back to Leads with a bare URL restores the last query this person used.
 */
export function useLeadQuery(): [LeadQuery, (next: LeadQuery) => void] {
  const { user } = useSession();
  const [params, setParams] = useSearchParams();
  const query = useMemo(() => leadQueryFromParams(params), [params]);

  const set = useCallback((next: LeadQuery) => {
    setParams((prev) => {
      const p = new URLSearchParams(prev);
      QUERY_KEYS.forEach((k) => p.delete(k));
      leadQueryToParams(next).forEach((v, k) => p.set(k, v));
      return p;
    }, { replace: true });
    try { localStorage.setItem(lastKey(user.id), leadQueryToParams(next).toString()); } catch { /* private mode */ }
  }, [setParams, user.id]);

  // Restore once, only when the URL carries no query of its own.
  useEffect(() => {
    if (QUERY_KEYS.some((k) => params.has(k))) return;
    const last = localStorage.getItem(lastKey(user.id));
    if (last) set(leadQueryFromParams(new URLSearchParams(last)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return [query, set];
}

export interface SavedView { name: string; params: string }

/** B5 · Named views, per person, on this device. */
export function useSavedViews() {
  const { user } = useSession();
  const [views, setViews] = useState<SavedView[]>(() => read(viewsKey(user.id), []));
  const persist = (v: SavedView[]) => { setViews(v); try { localStorage.setItem(viewsKey(user.id), JSON.stringify(v)); } catch { /* ignore */ } };
  return {
    views,
    save: (name: string, q: LeadQuery) => persist([...views.filter((v) => v.name !== name), { name, params: leadQueryToParams(q).toString() }]
      .sort((a, b) => a.name.localeCompare(b.name))),
    remove: (name: string) => persist(views.filter((v) => v.name !== name)),
  };
}
