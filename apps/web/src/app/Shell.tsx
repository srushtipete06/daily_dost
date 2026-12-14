import { Suspense, useEffect, useMemo, useState } from 'react';
import { NavLink, Navigate, Route, Routes } from 'react-router-dom';
import { can } from '@simplecrm/shared';
import { AddLead } from '../features/leads/AddLead';
import { AddTask } from '../features/tasks/AddTask';
import { LeadDrawer } from '../features/pipeline/LeadDrawer';
import { syncNow } from '../sync/store';
import { SyncCenter } from '../sync/SyncCenter';
import { CommandPalette, type Command } from './CommandPalette';
import { useOpenLead, useSearchQuery } from './navigation';
import { ROUTES } from './routes';
import { useSession } from './session-context';
import { OfflineBanner } from './OfflineBanner';

/**
 * B2 · App shell: role-aware nav, search, sync status, modals and the command palette.
 * Composition only — screens live in `features/*` and are reached through ROUTES.
 */
export function Shell({ onLogout }: { onLogout: () => void }) {
  const session = useSession();
  const role = session.user.role;
  const nav = useMemo(() => ROUTES.filter((r) => can(role, r.perm)), [role]);
  const [q, setQ] = useSearchQuery();
  const [openLeadId, openLead] = useOpenLead();
  const [modal, setModal] = useState<'lead' | 'task' | null>(null);
  const [palette, setPalette] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setPalette((p) => !p); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const actions: Command[] = [
    { id: 'sync', label: 'Sync now', hint: 'Action', run: () => void syncNow().catch(() => undefined) },
    ...(can(role, 'lead:create') ? [{ id: 'add-lead', label: 'Add a lead', hint: 'Action', run: () => setModal('lead') }] : []),
    ...(can(role, 'task:create') ? [{ id: 'add-task', label: 'Add a task', hint: 'Action', run: () => setModal('task') }] : []),
    { id: 'logout', label: 'Sign out', hint: 'Action', run: onLogout },
  ];

  return (
    <div className="app">
      <a className="skip" href="#main">Skip to content</a>
      <aside className="sidebar">
        <div className="logo"><span>●</span> SimpleCRM</div>
        <nav className="nav" aria-label="Main">
          {nav.map((r) => <NavLink key={r.path} to={r.path} end={r.path === '/'}>{r.label}</NavLink>)}
        </nav>
        <div className="small">
          <div className="who">{session.user.name}<br />{role.replace('_', ' ')}</div>
          <button className="btn" style={{ width: '100%' }} onClick={onLogout}>Sign out</button>
        </div>
      </aside>

      <main className="main" id="main">
        <header className="top">
          <input className="search" placeholder="Search a person or company…" value={q}
            onChange={(e) => setQ(e.target.value)} aria-label="Search" />
          <div className="top-actions">
            <SyncCenter />
            <button className="btn" onClick={() => setPalette(true)} aria-keyshortcuts="Meta+K Control+K">Search ⌘K</button>
            <button className="btn" onClick={() => void syncNow().catch(() => undefined)}>Sync now</button>
            {can(role, 'task:create') && <button className="btn" onClick={() => setModal('task')}>+ Task</button>}
            {can(role, 'lead:create') && <button className="btn primary" onClick={() => setModal('lead')}>+ Add lead</button>}
          </div>
        </header>

        <OfflineBanner />
        <Suspense fallback={<div className="empty">Loading…</div>}>
          <Routes>
            {nav.map((r) => <Route key={r.path} path={r.path} element={<r.Component />} />)}
            <Route path="*" element={<Navigate to={nav[0]?.path ?? '/'} replace />} />
          </Routes>
        </Suspense>
      </main>

      <nav className="tabbar" aria-label="Main">
        {nav.slice(0, 5).map((r) => <NavLink key={r.path} to={r.path} end={r.path === '/'}>{r.short}</NavLink>)}
      </nav>

      {openLeadId && <LeadDrawer id={openLeadId} role={role} userId={session.user.id} onClose={() => openLead(null)} />}
      {modal === 'lead' && <AddLead owner={session.user.id} onClose={() => setModal(null)} />}
      {modal === 'task' && <AddTask assignee={session.user.id} onClose={() => setModal(null)} />}
      {palette && <CommandPalette routes={nav} actions={actions} onClose={() => setPalette(false)} />}
    </div>
  );
}
