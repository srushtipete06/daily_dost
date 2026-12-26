/// <reference types="vite-plugin-pwa/vanillajs" />
import { useSyncExternalStore } from 'react';
import type { RegisterSWOptions } from 'vite-plugin-pwa/types';
import { isTauriRuntime } from './tauri-runtime';

export const PWA_INSTALL_DISMISSED_KEY = 'simplecrm.pwa.installDismissed';

export interface BeforeInstallPromptEvent extends Event {
  readonly platforms?: string[];
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
  prompt(): Promise<void>;
}

export type StoragePersistenceStatus =
  | 'unknown'
  | 'checking'
  | 'persisted'
  | 'not-persisted'
  | 'unsupported'
  | 'error';

export interface PwaState {
  canInstall: boolean;
  installDismissed: boolean;
  installed: boolean;
  installing: boolean;
  offlineReady: boolean;
  needRefresh: boolean;
  storageStatus: StoragePersistenceStatus;
  persisted: boolean;
}

export type RegisterSwFn = (options?: RegisterSWOptions) => (reloadPage?: boolean) => Promise<void>;

interface StorageManagerLike {
  persisted?: () => Promise<boolean>;
  persist?: () => Promise<boolean>;
}

interface NavigatorLike {
  serviceWorker?: unknown;
  storage?: StorageManagerLike;
  standalone?: boolean;
}

interface WindowLike extends EventTarget {
  matchMedia?: (query: string) => { matches: boolean };
  navigator?: NavigatorLike;
}

interface StorageKvLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface PwaControllerOptions {
  win?: WindowLike;
  nav?: NavigatorLike;
  storageKv?: StorageKvLike;
  isDesktop?: () => boolean;
  registerSw?: RegisterSwFn;
}

const INITIAL_STATE: PwaState = {
  canInstall: false,
  installDismissed: false,
  installed: false,
  installing: false,
  offlineReady: false,
  needRefresh: false,
  storageStatus: 'unknown',
  persisted: false,
};

function defaultStorageKv(): StorageKvLike | undefined {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : undefined;
  } catch {
    return undefined;
  }
}

export function isStandaloneDisplayMode(win?: WindowLike, nav?: NavigatorLike): boolean {
  const targetNav = nav ?? win?.navigator;
  if (targetNav?.standalone === true) return true;
  try {
    return win?.matchMedia?.('(display-mode: standalone)').matches === true;
  } catch {
    return false;
  }
}

/**
 * B20 · Coordinates browser PWA lifecycle: service worker registration, install prompt handling,
 * and `navigator.storage.persist()` protection for IndexedDB offline data.
 */
export class PwaController {
  private state: PwaState;
  private readonly listeners = new Set<() => void>();
  private readonly win?: WindowLike;
  private readonly nav?: NavigatorLike;
  private readonly storageKv?: StorageKvLike;
  private readonly isDesktop: () => boolean;
  private readonly customRegisterSw?: RegisterSwFn;
  private deferredPrompt: BeforeInstallPromptEvent | null = null;
  private updateSw: ((reloadPage?: boolean) => Promise<void>) | null = null;
  private initialized = false;
  private storageCheckInFlight: Promise<boolean> | null = null;

  constructor(options: PwaControllerOptions = {}) {
    this.win = options.win ?? (typeof window !== 'undefined' ? (window as unknown as WindowLike) : undefined);
    this.nav = options.nav ?? (typeof navigator !== 'undefined' ? (navigator as unknown as NavigatorLike) : this.win?.navigator);
    this.storageKv = options.storageKv ?? defaultStorageKv();
    this.isDesktop = options.isDesktop ?? (() => {
      if (this.win) return '__TAURI_INTERNALS__' in this.win;
      return isTauriRuntime();
    });
    this.customRegisterSw = options.registerSw;

    const installed = isStandaloneDisplayMode(this.win, this.nav);
    this.state = {
      ...INITIAL_STATE,
      installed,
      installDismissed: this.readDismissed(),
    };
  }

  private readDismissed(): boolean {
    try {
      return this.storageKv?.getItem(PWA_INSTALL_DISMISSED_KEY) === '1';
    } catch {
      return false;
    }
  }

  private writeDismissed(dismissed: boolean): void {
    try {
      if (dismissed) this.storageKv?.setItem(PWA_INSTALL_DISMISSED_KEY, '1');
      else this.storageKv?.removeItem(PWA_INSTALL_DISMISSED_KEY);
    } catch {
      /* storage may be unavailable */
    }
  }

  private setState(patch: Partial<PwaState>): void {
    const next: PwaState = { ...this.state, ...patch };
    const changed = (Object.keys(next) as (keyof PwaState)[]).some((k) => next[k] !== this.state[k]);
    if (!changed) return;
    this.state = next;
    for (const listener of this.listeners) listener();
  }

  getSnapshot = (): PwaState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private readonly onBeforeInstallPrompt = (event: Event): void => {
    const promptEvent = event as BeforeInstallPromptEvent;
    if (typeof promptEvent.prompt !== 'function') return;
    promptEvent.preventDefault();
    this.deferredPrompt = promptEvent;
    this.setState({ canInstall: !this.state.installed });
  };

  private readonly onAppInstalled = (): void => {
    this.deferredPrompt = null;
    this.writeDismissed(false);
    this.setState({
      installed: true,
      canInstall: false,
      installing: false,
      installDismissed: false,
    });
    void this.ensurePersistentStorage();
  };

  async initialize(): Promise<void> {
    if (this.initialized || this.isDesktop() || !this.win) return;
    this.initialized = true;
    this.win.addEventListener('beforeinstallprompt', this.onBeforeInstallPrompt);
    this.win.addEventListener('appinstalled', this.onAppInstalled);

    await Promise.all([
      this.registerServiceWorker(),
      this.ensurePersistentStorage(),
    ]);
  }

  dispose(): void {
    if (!this.initialized || !this.win) return;
    this.win.removeEventListener('beforeinstallprompt', this.onBeforeInstallPrompt);
    this.win.removeEventListener('appinstalled', this.onAppInstalled);
    this.initialized = false;
  }

  async registerServiceWorker(): Promise<void> {
    if (this.isDesktop() || !this.nav || !('serviceWorker' in this.nav) || !this.nav.serviceWorker) return;
    try {
      const registerSW = this.customRegisterSw ?? (await import('virtual:pwa-register')).registerSW;
      this.updateSw = registerSW({
        immediate: true,
        onOfflineReady: () => this.setState({ offlineReady: true }),
        onNeedRefresh: () => this.setState({ needRefresh: true }),
        onRegisterError: (error: unknown) => {
          console.error('Could not register service worker', error);
        },
      });
    } catch (error) {
      console.error('Could not load service worker registration', error);
    }
  }

  async applyUpdate(): Promise<void> {
    if (!this.updateSw) return;
    await this.updateSw(true);
    this.setState({ needRefresh: false });
  }

  async ensurePersistentStorage(): Promise<boolean> {
    if (this.isDesktop()) return false;
    if (this.storageCheckInFlight) return this.storageCheckInFlight;

    const storage = this.nav?.storage;
    if (!storage || typeof storage.persist !== 'function') {
      this.setState({ storageStatus: 'unsupported', persisted: false });
      return false;
    }

    this.setState({ storageStatus: 'checking' });
    this.storageCheckInFlight = (async () => {
      try {
        if (typeof storage.persisted === 'function' && (await storage.persisted())) {
          this.setState({ storageStatus: 'persisted', persisted: true });
          return true;
        }
        const granted = await storage.persist!();
        this.setState({
          storageStatus: granted ? 'persisted' : 'not-persisted',
          persisted: granted,
        });
        return granted;
      } catch {
        this.setState({ storageStatus: 'error', persisted: false });
        return false;
      } finally {
        this.storageCheckInFlight = null;
      }
    })();

    return this.storageCheckInFlight;
  }

  async promptInstall(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
    const promptEvent = this.deferredPrompt;
    if (!promptEvent) return 'unavailable';

    this.setState({ installing: true });
    try {
      await promptEvent.prompt();
      const { outcome } = await promptEvent.userChoice;
      this.deferredPrompt = null;
      if (outcome === 'accepted') {
        this.writeDismissed(false);
        this.setState({
          installed: true,
          canInstall: false,
          installing: false,
          installDismissed: false,
        });
        void this.ensurePersistentStorage();
      } else {
        this.writeDismissed(true);
        this.setState({
          canInstall: false,
          installing: false,
          installDismissed: true,
        });
      }
      return outcome;
    } catch {
      this.deferredPrompt = null;
      this.setState({ canInstall: false, installing: false });
      return 'unavailable';
    }
  }

  dismissInstallPrompt(): void {
    this.writeDismissed(true);
    this.setState({ installDismissed: true });
  }
}

export const pwa = new PwaController();

export function initializePwa(): Promise<void> {
  return pwa.initialize();
}

export function usePwaState(controller: PwaController = pwa): PwaState {
  return useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
}
