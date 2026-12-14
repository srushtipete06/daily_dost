import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { DEFAULT_TENANT_SETTINGS, openStages, type TenantSettings } from '@simplecrm/shared';
import { BASE, getToken, type Sess } from './session';

/**
 * A16 (mobile) · The workspace's stages and currency, fetched once per launch and cached in
 * memory. A phone that cannot reach the server renders the defaults rather than an empty board;
 * the stage a rep picks is validated server-side anyway, so a stale list is safe.
 */
const Ctx = createContext<TenantSettings>(DEFAULT_TENANT_SETTINGS);

export function SettingsProvider({ sess, children }: { sess: Sess; children: ReactNode }) {
  const [settings, setSettings] = useState<TenantSettings>(DEFAULT_TENANT_SETTINGS);
  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const r = await fetch(`${BASE}/v1/tenant/settings`, { headers: { authorization: `Bearer ${await getToken()}` } });
        if (!r.ok || !live) return;
        setSettings({ ...DEFAULT_TENANT_SETTINGS, ...((await r.json()) as TenantSettings) });
      } catch { /* offline: the defaults stand */ }
    })();
    return () => { live = false; };
  }, [sess.user.id]);
  return <Ctx.Provider value={settings}>{children}</Ctx.Provider>;
}

export const useSettings = () => useContext(Ctx);
export function useStages() {
  const s = useSettings();
  return { stages: s.stages, open: openStages(s), wonStage: s.wonStage, lostStage: s.lostStage };
}
