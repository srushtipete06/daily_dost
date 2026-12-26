import { useCallback, useEffect, useRef } from 'react';

/**
 * B21 · Global keyboard shortcuts.
 *
 * Shortcuts are ignored while focus is inside a text input/textarea/editable unless
 * `global: true`, so typing in a field never triggers an app-wide action. `mod` maps to
 * Cmd on Mac and Ctrl elsewhere.
 */
export type Shortcut = {
  key: string;
  /** Cmd/Ctrl modifier. */
  mod?: boolean;
  shift?: boolean;
  label: string;
  desc: string;
  run: () => void;
  /** Works even when focus is in a text input. */
  global?: boolean;
};

function matchKey(e: KeyboardEvent, s: Shortcut): boolean {
  const mod = (e.metaKey || e.ctrlKey) === !!s.mod;
  const shift = e.shiftKey === !!s.shift;
  return mod && shift && e.key.toLowerCase() === s.key.toLowerCase();
}

export { matchKey };

function inTextInput(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.isContentEditable === true
  );
}

export { inTextInput };

export function useKeyboardShortcuts(shortcuts: Shortcut[]): void {
  const latest = useRef<Shortcut[]>(shortcuts);
  latest.current = shortcuts;

  const onKey = useCallback((e: KeyboardEvent) => {
    const match = latest.current.find((s) => matchKey(e, s));
    if (!match) return;
    if (inTextInput(e.target) && !match.global) return;
    e.preventDefault();
    match.run();
  }, []);

  useEffect(() => {
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onKey]);
}

/** Render a plain-language list of the global shortcuts for the help dialog. */
export function shortcutsList(shortcuts: Shortcut[]): { key: string; label: string; desc: string }[] {
  return shortcuts.map((s) => ({
    key: (s.mod ? '⌘/Ctrl+' : '') + (s.shift ? 'Shift+' : '') + s.key.toUpperCase(),
    label: s.label,
    desc: s.desc,
  }));
}
