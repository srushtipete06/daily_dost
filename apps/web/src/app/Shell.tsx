import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import { PwaBanner } from './PwaBanner';
import { pwa, usePwaState } from './pwa';
import { ThemeSelector } from './ThemeSelector';
import { DesktopUpdater } from './DesktopUpdater';
import { AppLockControls } from './AppLock';
import { useKeyboardShortcuts, type Shortcut } from './keyboard-shortcuts';
import { ShortcutsHelp } from './ShortcutsHelp';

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
  const [moreOpen, setMoreOpen] = useState(false);
  const [shortcutsHelpOpen, setShortcutsHelpOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const pwaState = usePwaState();
  const [theme, setTheme] = useState<'light' | 'dark' | 'system'>(() => {
    try { const saved = localStorage.getItem('dailydost.theme'); return saved === 'dark' || saved === 'system' ? saved : 'light'; } catch { return 'light'; }
  });

  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = () => { document.documentElement.dataset.theme = theme === 'system' ? (media.matches ? 'dark' : 'light') : theme; };
    apply(); media.addEventListener('change', apply);
    try { localStorage.setItem('dailydost.theme', theme); } catch { /* storage may be disabled */ }
    return () => media.removeEventListener('change', apply);
  }, [theme]);

  const shortcuts: Shortcut[] = [
    { key: 'k', mod: true, label: 'Command palette', desc: 'Jump to a screen, a person, or an action.', run: () => setPalette((p) => !p) },
    { key: '/', global: true, label: 'Search', desc: 'Focus the shell search box.', run: () => { searchRef.current?.focus(); } },
    { key: 's', label: 'Sync now', desc: 'Push pending changes up and pull the latest down.', run: () => void syncNow().catch(() => undefined) },
    { key: '?', label: 'Shortcuts help', desc: 'Show this list of keyboard shortcuts.', run: () => setShortcutsHelpOpen(true) },
  ];

  useKeyboardShortcuts(shortcuts);

  const actions: Command[] = [
    { id: 'sync', label: 'Sync now', hint: 'Action', run: () => void syncNow().catch(() => undefined) },
    ...(can(role, 'lead:create') ? [{ id: 'add-lead', label: 'Add a lead', hint: 'Action', run: () => setModal('lead') }] : []),
    ...(can(role, 'task:create') ? [{ id: 'add-task', label: 'Add a task', hint: 'Action', run: () => setModal('task') }] : []),
    ...(pwaState.canInstall && !pwaState.installed ? [{ id: 'install-pwa', label: 'Install app', hint: 'Action', run: () => void pwa.promptInstall() }] : []),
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
          <DesktopUpdater />
          <AppLockControls />
          <div className="theme-picker"><span>Appearance</span><ThemeSelector value={theme} onChange={setTheme} /></div>
          <div className="who">{session.user.name}<br />{role.replace('_', ' ')}</div>
          <button className="btn" style={{ width: '100%' }} onClick={onLogout}>Sign out</button>
        </div>
      </aside>

      <main className="main" id="main">
        <header className="top">
          <input ref={searchRef} className="search" placeholder="Search a person or company…" value={q}
            onChange={(e) => setQ(e.target.value)} aria-label="Search" aria-keyshortcuts="/" />
          <div className="top-actions">
            <SyncCenter />
            <button className="btn" onClick={() => setPalette(true)} aria-keyshortcuts="Mod+K">Command palette ⌘K</button>
            <button className="btn" onClick={() => void syncNow().catch(() => undefined)} aria-keyshortcuts="s">Sync now</button>
            {can(role, 'task:create') && <button className="btn" onClick={() => setModal('task')}>+ Task</button>}
            {can(role, 'lead:create') && <button className="btn primary" onClick={() => setModal('lead')}>+ Add lead</button>}
          </div>
        </header>

        <OfflineBanner />
        <PwaBanner />
        <Suspense fallback={<div className="empty">Loading…</div>}>
          <Routes>
            {nav.map((r) => <Route key={r.path} path={r.path} element={<r.Component />} />)}
            <Route path="*" element={<Navigate to={nav[0]?.path ?? '/'} replace />} />
          </Routes>
        </Suspense>
      </main>

      <nav className="tabbar" aria-label="Main">
        {nav.slice(0, 4).map((r) => <NavLink key={r.path} to={r.path} end={r.path === '/'} onClick={() => setMoreOpen(false)}>{r.short}</NavLink>)}
        {nav.length > 4 && <button className={moreOpen ? 'active' : ''} aria-expanded={moreOpen} onClick={() => setMoreOpen((v) => !v)}>More</button>}
      </nav>
      {moreOpen && <div className="mobile-more" aria-label="More sections">
        {nav.slice(4).map((r) => <NavLink key={r.path} to={r.path} onClick={() => setMoreOpen(false)}>{r.label}</NavLink>)}
        <div className="theme-picker"><span>Appearance</span><ThemeSelector value={theme} onChange={setTheme} /></div>
        <button className="btn" onClick={onLogout}>Sign out</button>
      </div>}

      {openLeadId && <LeadDrawer id={openLeadId} role={role} userId={session.user.id} onClose={() => openLead(null)} />}
      {modal === 'lead' && <AddLead owner={session.user.id} onClose={() => setModal(null)} />}
      {modal === 'task' && <AddTask assignee={session.user.id} onClose={() => setModal(null)} />}
      {palette && <CommandPalette routes={nav} actions={actions} onClose={() => setPalette(false)} />}
      {shortcutsHelpOpen && <ShortcutsHelp shortcuts={shortcuts} onClose={() => setShortcutsHelpOpen(false)} />}
    </div>
  );
}
