import { describe, expect, it, vi } from 'vitest';
import { PWA_INSTALL_DISMISSED_KEY, PwaController, type RegisterSwFn } from './pwa';

function createKvStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
    removeItem: (key: string) => { map.delete(key); },
    dump: () => Object.fromEntries(map.entries()),
  };
}

function createWindow(options: { standalone?: boolean; desktop?: boolean } = {}) {
  const win = new EventTarget() as EventTarget & {
    matchMedia: (query: string) => { matches: boolean };
    __TAURI_INTERNALS__?: Record<string, unknown>;
  };
  win.matchMedia = (query: string) => ({
    matches: query === '(display-mode: standalone)' && options.standalone === true,
  });
  if (options.desktop) {
    win.__TAURI_INTERNALS__ = {};
  }
  return win;
}

function createInstallEvent(outcome: 'accepted' | 'dismissed') {
  const event = new Event('beforeinstallprompt', { cancelable: true }) as Event & {
    prompt: ReturnType<typeof vi.fn>;
    userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
  };
  event.prompt = vi.fn(async () => undefined);
  event.userChoice = Promise.resolve({ outcome, platform: 'web' });
  return event;
}

describe('B20 PWA controller', () => {
  it('registers the service worker and exposes offline-ready and update states in browser', async () => {
    const win = createWindow();
    const updateSw = vi.fn(async () => undefined);
    let capturedOptions: Parameters<RegisterSwFn>[0];
    const registerSw: RegisterSwFn = vi.fn((options) => {
      capturedOptions = options;
      return updateSw;
    });

    const controller = new PwaController({
      win,
      nav: {
        serviceWorker: {},
        storage: {
          persisted: vi.fn(async () => true),
          persist: vi.fn(async () => true),
        },
      },
      storageKv: createKvStorage(),
      registerSw,
    });

    await controller.initialize();
    expect(registerSw).toHaveBeenCalledTimes(1);
    expect(capturedOptions?.immediate).toBe(true);

    capturedOptions?.onOfflineReady?.();
    expect(controller.getSnapshot().offlineReady).toBe(true);

    capturedOptions?.onNeedRefresh?.();
    expect(controller.getSnapshot().needRefresh).toBe(true);

    await controller.applyUpdate();
    expect(updateSw).toHaveBeenCalledWith(true);
    expect(controller.getSnapshot().needRefresh).toBe(false);
    controller.dispose();
  });

  it('skips service worker registration and storage persistence inside Tauri desktop', async () => {
    const win = createWindow({ desktop: true });
    const registerSw = vi.fn(() => async () => undefined);
    const persist = vi.fn(async () => true);

    const controller = new PwaController({
      win,
      nav: { serviceWorker: {}, storage: { persist } },
      storageKv: createKvStorage(),
      registerSw,
    });

    await controller.initialize();
    expect(registerSw).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
    controller.dispose();
  });

  it('captures beforeinstallprompt, handles accepted install, and re-checks persistent storage', async () => {
    const win = createWindow();
    const persist = vi.fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const persisted = vi.fn(async () => false);

    const controller = new PwaController({
      win,
      nav: { serviceWorker: {}, storage: { persisted, persist } },
      storageKv: createKvStorage(),
      registerSw: vi.fn(() => async () => undefined),
    });

    await controller.initialize();
    expect(controller.getSnapshot().storageStatus).toBe('not-persisted');
    expect(controller.getSnapshot().canInstall).toBe(false);

    const promptEvent = createInstallEvent('accepted');
    win.dispatchEvent(promptEvent);

    expect(promptEvent.defaultPrevented).toBe(true);
    expect(controller.getSnapshot().canInstall).toBe(true);

    const outcome = await controller.promptInstall();
    expect(outcome).toBe('accepted');
    expect(promptEvent.prompt).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().installed).toBe(true);
    expect(controller.getSnapshot().canInstall).toBe(false);

    await vi.waitFor(() => {
      expect(controller.getSnapshot().storageStatus).toBe('persisted');
    });
    expect(controller.getSnapshot().persisted).toBe(true);
    controller.dispose();
  });

  it('persists install prompt dismissal across controller instances', async () => {
    const win = createWindow();
    const storageKv = createKvStorage();
    const controller = new PwaController({
      win,
      nav: { storage: { persisted: async () => true, persist: async () => true } },
      storageKv,
      registerSw: vi.fn(() => async () => undefined),
    });

    await controller.initialize();
    const promptEvent = createInstallEvent('dismissed');
    win.dispatchEvent(promptEvent);

    const outcome = await controller.promptInstall();
    expect(outcome).toBe('dismissed');
    expect(controller.getSnapshot().installDismissed).toBe(true);
    expect(storageKv.getItem(PWA_INSTALL_DISMISSED_KEY)).toBe('1');
    controller.dispose();

    const reloaded = new PwaController({
      win,
      nav: { storage: { persisted: async () => true, persist: async () => true } },
      storageKv,
    });
    expect(reloaded.getSnapshot().installDismissed).toBe(true);
  });

  it('handles appinstalled and already-standalone display modes', async () => {
    const standaloneController = new PwaController({
      win: createWindow({ standalone: true }),
      storageKv: createKvStorage(),
    });
    expect(standaloneController.getSnapshot().installed).toBe(true);

    const win = createWindow();
    const controller = new PwaController({
      win,
      nav: { storage: { persisted: async () => false, persist: async () => true } },
      storageKv: createKvStorage({ [PWA_INSTALL_DISMISSED_KEY]: '1' }),
      registerSw: vi.fn(() => async () => undefined),
    });
    await controller.initialize();
    win.dispatchEvent(createInstallEvent('accepted'));
    win.dispatchEvent(new Event('appinstalled'));

    expect(controller.getSnapshot().installed).toBe(true);
    expect(controller.getSnapshot().canInstall).toBe(false);
    expect(controller.getSnapshot().installDismissed).toBe(false);
    controller.dispose();
  });

  it('handles navigator.storage.persist() already persisted, unsupported, error, and concurrency', async () => {
    const alreadyPersisted = vi.fn(async () => true);
    const persistSpy = vi.fn(async () => false);
    const c1 = new PwaController({
      win: createWindow(),
      nav: { storage: { persisted: alreadyPersisted, persist: persistSpy } },
      storageKv: createKvStorage(),
    });
    expect(await c1.ensurePersistentStorage()).toBe(true);
    expect(persistSpy).not.toHaveBeenCalled();
    expect(c1.getSnapshot().storageStatus).toBe('persisted');

    const c2 = new PwaController({
      win: createWindow(),
      nav: {},
      storageKv: createKvStorage(),
    });
    expect(await c2.ensurePersistentStorage()).toBe(false);
    expect(c2.getSnapshot().storageStatus).toBe('unsupported');

    const c3 = new PwaController({
      win: createWindow(),
      nav: { storage: { persisted: async () => { throw new Error('blocked'); }, persist: async () => true } },
      storageKv: createKvStorage(),
    });
    expect(await c3.ensurePersistentStorage()).toBe(false);
    expect(c3.getSnapshot().storageStatus).toBe('error');

    let resolvePersist!: (v: boolean) => void;
    const singlePersist = vi.fn(() => new Promise<boolean>((r) => { resolvePersist = r; }));
    const c4 = new PwaController({
      win: createWindow(),
      nav: { storage: { persisted: async () => false, persist: singlePersist } },
      storageKv: createKvStorage(),
    });
    const p1 = c4.ensurePersistentStorage();
    const p2 = c4.ensurePersistentStorage();
    await vi.waitFor(() => expect(singlePersist).toHaveBeenCalledTimes(1));
    resolvePersist(true);
    expect(await Promise.all([p1, p2])).toEqual([true, true]);
  });
});
