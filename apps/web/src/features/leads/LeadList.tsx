import { useEffect, useMemo, useState } from 'react';
import { activeFilterCount, applyLeadQuery, can, EMPTY_LEAD_QUERY, LEAD_SORT_KEYS, leadQueryFromParams, TEMPERATURES, type LeadQuery } from '@simplecrm/shared';
import { useOpenLead } from '../../app/navigation';
import { api } from '../../app/session';
import { useSession } from '../../app/session-context';
import { useSettings } from '../../app/settings-context';
import type { Lead } from '../../app/types';
import { useRows } from '../../sync/store';
import { initial, money } from '../../ui/format';
import { VirtualList } from '../../ui/VirtualList';
import { EmptyState } from '../../ui/EmptyState';
import { exportLeads, ImportWizard } from './ImportWizard';
import { useLeadQuery, useSavedViews } from './useLeadQuery';
import { emptyListCopy } from '../../sync/state-copy';

const ROW = 76;
const SORT_LABEL: Record<(typeof LEAD_SORT_KEYS)[number], string> = {
  updated: 'Last changed', created: 'Date added', name: 'Name', value: 'Value', stage: 'Stage', temp: 'Temperature',
};
const toggle = (list: string[], v: string) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);

/** Owners to filter by: yourself always; everyone by name if you can manage users. */
function useOwners() {
  const { user } = useSession();
  const [people, setPeople] = useState<{ id: string; name: string }[]>([]);
  useEffect(() => {
    if (!can(user.role, 'user:manage')) return;
    api<{ id: string; name: string }[]>('/v1/admin/users').then(setPeople).catch(() => undefined);
  }, [user.role]);
  return people.filter((p) => p.id !== user.id);
}

/**
 * B5 · Lead list. Search (the shell's box), filters, sort and saved views, all over the device's
 * own copy of the leads, so it works offline and answers instantly. The query lives in the URL,
 * so it survives a reload. Rows are virtualised: only the ones in view are rendered.
 */
export function LeadList() {
  const [, openLead] = useOpenLead();
  const { user } = useSession();
  const settings = useSettings();
  const leads = useRows<Lead>('leads');
  const [query, setQuery] = useLeadQuery();
  const views = useSavedViews();
  const owners = useOwners();
  const [naming, setNaming] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [exportError, setExportError] = useState('');

  const shown = useMemo(() => applyLeadQuery(leads, query, user.id, settings.stages), [leads, query, user.id, settings.stages]);
  const total = useMemo(() => leads.filter((l) => !l.deletedAt).length, [leads]);
  const knownTags = useMemo(() => [...new Set([...settings.tags, ...leads.flatMap((l) => l.tags ?? [])])].sort(), [settings.tags, leads]);
  const set = (patch: Partial<LeadQuery>) => setQuery({ ...query, ...patch });
  const n = activeFilterCount(query);

  return (
    <section>
      <div className="page-head">
        <h1>Leads</h1>
        <div className="actions">
          {can(user.role, 'lead:create') && <button className="btn" onClick={() => setImporting(true)}>Import</button>}
          {can(user.role, 'export:read') && (
            <button className="btn" onClick={() => exportLeads().then(() => setExportError('')).catch(() => setExportError('Exporting needs a connection.'))}>Export</button>)}
        </div>
      </div>
      {exportError && <div className="err" role="alert">{exportError}</div>}
      {importing && <ImportWizard onClose={() => setImporting(false)} />}
      <div className="sub">
        {shown.length === total ? `${total} lead${total === 1 ? '' : 's'}` : `${shown.length} of ${total} leads`}
        {query.q && <> matching “{query.q}”</>}
      </div>

      <div className="panel filters" role="search" aria-label="Filter leads">
        <fieldset>
          <legend>Stage</legend>
          {settings.stages.map((s) => (
            <button key={s} type="button" className={`fchip ${query.stages.includes(s) ? 'on' : ''}`} aria-pressed={query.stages.includes(s)}
              onClick={() => set({ stages: toggle(query.stages, s) })}>{s}</button>))}
        </fieldset>
        <fieldset>
          <legend>Temperature</legend>
          {TEMPERATURES.map((t) => (
            <button key={t} type="button" className={`fchip ${query.temps.includes(t) ? 'on' : ''}`} aria-pressed={query.temps.includes(t)}
              onClick={() => set({ temps: toggle(query.temps, t) })}>{t}</button>))}
        </fieldset>
        <fieldset>
          <legend>Source</legend>
          {settings.sources.map((s) => (
            <button key={s} type="button" className={`fchip ${query.sources.includes(s) ? 'on' : ''}`} aria-pressed={query.sources.includes(s)}
              onClick={() => set({ sources: toggle(query.sources, s) })}>{s}</button>))}
        </fieldset>

        <div className="frow">
          <label>Tag
            <select value="" onChange={(e) => e.target.value && set({ tags: [...query.tags, e.target.value] })}>
              <option value="">Add a tag…</option>
              {knownTags.filter((t) => !query.tags.includes(t)).map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
          </label>
          {query.tags.map((t) => (
            <button key={t} type="button" className="fchip on" aria-label={`Remove tag ${t}`} onClick={() => set({ tags: query.tags.filter((x) => x !== t) })}>#{t} ✕</button>))}

          <label>Owner
            <select value={query.owner} onChange={(e) => set({ owner: e.target.value })}>
              <option value="any">Anyone I can see</option>
              <option value="me">Me</option>
              {owners.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>

          <label>
            <select aria-label="Date to filter by" value={query.dateField} onChange={(e) => set({ dateField: e.target.value as LeadQuery['dateField'] })}>
              <option value="created">Added</option>
              <option value="updated">Changed</option>
            </select>
            {' '}from <input type="date" value={query.from} max={query.to || undefined} onChange={(e) => set({ from: e.target.value })} />
          </label>
          <label>to <input type="date" value={query.to} min={query.from || undefined} onChange={(e) => set({ to: e.target.value })} /></label>

          <label>Sort
            <select value={query.sort} onChange={(e) => set({ sort: e.target.value as LeadQuery['sort'] })}>
              {LEAD_SORT_KEYS.map((k) => <option key={k} value={k}>{SORT_LABEL[k]}</option>)}
            </select>
          </label>
          <button type="button" className="btn" aria-label={query.dir === 'asc' ? 'Ascending, switch to descending' : 'Descending, switch to ascending'}
            onClick={() => set({ dir: query.dir === 'asc' ? 'desc' : 'asc' })}>{query.dir === 'asc' ? '↑' : '↓'}</button>

          {n > 0 && <button type="button" className="btn ghost" onClick={() => setQuery({ ...EMPTY_LEAD_QUERY, q: query.q, sort: query.sort, dir: query.dir })}>Clear filters ({n})</button>}
        </div>

        <div className="frow">
          <label>View
            <select value="" onChange={(e) => {
              const v = views.views.find((x) => x.name === e.target.value);
              if (v) setQuery(leadQueryFromParams(new URLSearchParams(v.params)));
            }}>
              <option value="">{views.views.length ? 'Open a saved view…' : 'No saved views yet'}</option>
              {views.views.map((v) => <option key={v.name} value={v.name}>{v.name}</option>)}
            </select>
          </label>
          {naming === null
            ? <button type="button" className="btn" onClick={() => setNaming('')}>Save this view</button>
            : (
              <form className="frow" onSubmit={(e) => { e.preventDefault(); if (naming.trim()) { views.save(naming.trim(), query); setNaming(null); } }}>
                <input autoFocus aria-label="View name" placeholder="e.g. Hot WhatsApp leads" maxLength={60} value={naming} onChange={(e) => setNaming(e.target.value)} />
                <button className="btn primary" disabled={!naming.trim()}>Save</button>
                <button type="button" className="btn" onClick={() => setNaming(null)}>Cancel</button>
              </form>)}
          {views.views.length > 0 && (
            <details>
              <summary>Manage views</summary>
              {views.views.map((v) => (
                <div key={v.name}>{v.name} <button type="button" className="btn" aria-label={`Delete view ${v.name}`} onClick={() => views.remove(v.name)}>Delete</button></div>))}
            </details>)}
        </div>
      </div>

      <div className="panel">
        {shown.length
          ? (
            <VirtualList items={shown} rowHeight={ROW} keyOf={(l) => l.id} label="Leads" render={(l) => (
              <button className="lead" onClick={() => openLead(l.id)}>
                <div className="person">
                  <div className="avatar" aria-hidden="true">{initial(l.name)}</div>
                  <div className="lead-main">
                    <strong>{l.name}</strong>
                    <span>{[l.company, l.interest].filter(Boolean).join(' · ')}{(l.tags ?? []).length ? `  #${l.tags!.join(' #')}` : ''}</span>
                  </div>
                </div>
                <div className="actions">
                  <span className="pill">{money(l.valueMinor, l.currency)}</span>
                  <span className={`pill ${l.temp === 'Hot' ? 'hot' : ''}`}>{l.temp}</span>
                  <span className="pill">{l.stage}</span>
                </div>
              </button>)} />)
          : <EmptyState {...emptyListCopy('lead', n > 0)}
            action={n > 0
              ? { label: 'Clear filters', onClick: () => setQuery({ ...EMPTY_LEAD_QUERY, q: query.q, sort: query.sort, dir: query.dir }) }
              : undefined} />}
      </div>
    </section>
  );
}
