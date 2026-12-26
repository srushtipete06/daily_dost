import { useState } from 'react';
import { useSyncState } from '../sync/store';
import { pwa, usePwaState } from './pwa';
import { isTauriRuntime } from './tauri-runtime';

/**
 * B20 · Browser-only PWA banner: surfaces the install prompt when the browser offers it,
 * refreshes if a new service worker is waiting, and warns when unsynced local data sits in
 * non-persistent browser storage.
 */
export function PwaBanner() {
  const desktop = isTauriRuntime();
  const state = usePwaState();
  const sync = useSyncState();
  const [storageNoticeDismissed, setStorageNoticeDismissed] = useState(false);

  if (desktop) return null;

  const showInstall = state.canInstall && !state.installed && !state.installDismissed;
  const showStorageWarning =
    !storageNoticeDismissed
    && state.storageStatus === 'not-persisted'
    && sync.pending > 0;

  if (!showInstall && !state.needRefresh && !showStorageWarning) return null;

  return (
    <>
      {state.needRefresh && (
        <div className="note pwa-banner" role="status">
          <span>A new version of Daily Dost is ready for offline use.</span>
          <div className="actions">
            <button className="btn primary" type="button" onClick={() => void pwa.applyUpdate()}>
              Reload to update
            </button>
          </div>
        </div>
      )}
      {showInstall && (
        <div className="note pwa-banner" role="region" aria-label="Install app">
          <span>
            <strong>Install Daily Dost</strong> for faster launch and reliable offline access.
          </span>
          <div className="actions">
            <button
              className="btn primary"
              type="button"
              disabled={state.installing}
              onClick={() => void pwa.promptInstall()}
            >
              {state.installing ? 'Installing…' : 'Install app'}
            </button>
            <button className="btn" type="button" onClick={() => pwa.dismissInstallPrompt()}>
              Not now
            </button>
          </div>
        </div>
      )}
      {showStorageWarning && (
        <div className="note warn pwa-banner" role="status">
          <span>
            Browser offline storage is not marked persistent yet, and you have {sync.pending} unsynced{' '}
            {sync.pending === 1 ? 'change' : 'changes'}. Keep this tab or install the app until sync finishes.
          </span>
          <div className="actions">
            <button className="btn" type="button" onClick={() => void pwa.ensurePersistentStorage()}>
              Protect offline data
            </button>
            <button className="btn" type="button" onClick={() => setStorageNoticeDismissed(true)}>
              Dismiss
            </button>
          </div>
        </div>
      )}
    </>
  );
}
