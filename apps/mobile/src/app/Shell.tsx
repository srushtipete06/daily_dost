import { useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import { can } from '@simplecrm/shared';
import { useSyncEngine } from '../sync/engine';
import { t } from '../ui/theme';
import { SettingsProvider } from './settings-context';
import { TABS } from './routes';
import { useSession } from './session-context';
import type { Sess } from './session';

/**
 * C1 · The mobile shell: the tab bar, the offline banner, and the one place a screen is chosen.
 *
 * Deliberately hand-rolled rather than react-navigation. The app has four tabs, no stacks and
 * no URL scheme yet; a tab bar is ~40 lines, and the one thing navigation libraries buy us —
 * deep links — is not wired on mobile until C9. Cross-screen state travels the same way it does
 * on the web: as a value held here (openLeadId), never as an import between feature folders.
 */
export function Shell({ sess, onSignOut }: { sess: Sess; onSignOut: () => void }) {
  const sync = useSyncEngine(sess);
  const role = useSession().user.role;
  const tabs = useMemo(() => TABS.filter((tab) => can(role, tab.perm)), [role]);
  const [active, setActive] = useState(tabs[0]?.key ?? 'leads');
  const [openLeadId, setOpenLead] = useState<string | null>(null);

  const current = tabs.find((tab) => tab.key === active) ?? tabs[0];
  if (!current) return <Text style={{ padding: t.s[5], color: t.muted }}>This account has no screens it may open.</Text>;

  const offline = sync.status.s === 'offline' || sync.status.s === 'error';
  const initialSyncProgress = sync.progress?.phase === 'initial'
    && (sync.progress.state === 'started' || sync.progress.state === 'page')
    ? sync.progress
    : null;

  return (
    <View style={{ flex: 1, backgroundColor: t.bg }}>
      {offline && (
        <View accessibilityRole="alert" style={{ backgroundColor: t.warnSoft, paddingVertical: t.s[2], paddingHorizontal: t.s[4] }}>
          <Text style={{ color: t.warn, fontSize: t.text.sm }}>
            Working offline{sync.status.p ? ` · ${sync.status.p} change${sync.status.p === 1 ? '' : 's'} waiting to sync` : ' · everything is saved on this phone'}
          </Text>
        </View>)}
      {initialSyncProgress && (
        <View
          accessible
          accessibilityRole="progressbar"
          accessibilityLabel={`Initial sync: ${initialSyncProgress.rowsProcessed} records across ${initialSyncProgress.pagesProcessed} pages`}
          accessibilityLiveRegion="polite"
          style={{ flexDirection: 'row', alignItems: 'center', gap: t.s[2], paddingVertical: t.s[2], paddingHorizontal: t.s[4] }}
        >
          <ActivityIndicator size="small" color={t.brand} />
          <Text style={{ color: t.muted, fontSize: t.text.sm }}>
            Initial sync · {initialSyncProgress.rowsProcessed.toLocaleString()} records · {initialSyncProgress.pagesProcessed} pages
            {initialSyncProgress.hasMore ? ' · loading more' : ' · finishing'}
          </Text>
        </View>
      )}

      <View style={{ flex: 1 }}>
        <current.Screen sync={sync} onSignOut={onSignOut} openLead={setOpenLead} openLeadId={openLeadId} />
      </View>

      <View style={{ flexDirection: 'row', borderTopWidth: 1, borderTopColor: t.line, backgroundColor: t.surface }}>
        {tabs.map((tab) => {
          const on = tab.key === current.key;
          return (
            <Pressable key={tab.key} accessibilityRole="tab" accessibilityState={{ selected: on }} accessibilityLabel={tab.label}
              onPress={() => { setActive(tab.key); setOpenLead(null); }}
              style={{ flex: 1, alignItems: 'center', paddingVertical: t.s[3], minHeight: 48 }}>
              <Text style={{ fontSize: t.text.lg, color: on ? t.brand : t.muted }}>{tab.icon}</Text>
              <Text style={{ fontSize: t.text.xs, color: on ? t.brandInk : t.muted, fontWeight: on ? '700' : '400' }}>{tab.label}</Text>
            </Pressable>);
        })}
      </View>
    </View>
  );
}

export function AuthedApp({ sess, onSignOut }: { sess: Sess; onSignOut: () => void }) {
  return (
    <SettingsProvider sess={sess}>
      <Shell sess={sess} onSignOut={onSignOut} />
    </SettingsProvider>
  );
}
