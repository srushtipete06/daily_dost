import { describe, expect, it } from 'vitest';
import { matchKey, shortcutsList, type Shortcut } from './keyboard-shortcuts';

const base: Shortcut = {
  key: 'k', mod: true, label: 'Palette', desc: 'Open palette', run: () => undefined,
};

function ev(overrides: Record<string, any>): any {
  return { key: 'k', metaKey: false, ctrlKey: false, shiftKey: false, ...overrides };
}

describe('B21 · keyboard shortcuts', () => {
  it('matches mod+key regardless of case', () => {
    expect(matchKey(ev({ key: 'K', metaKey: true }), base)).toBe(true);
    expect(matchKey(ev({ key: 'k', ctrlKey: true }), base)).toBe(true);
  });

  it('rejects wrong modifier', () => {
    expect(matchKey(ev({ key: 'k' }), base)).toBe(false);
    expect(matchKey(ev({ key: 'k', metaKey: true, shiftKey: true }), base)).toBe(false);
  });

  it('matches shift+key when shift required', () => {
    const s: Shortcut = { ...base, key: 's', shift: true };
    expect(matchKey(ev({ key: 'S', metaKey: true, shiftKey: true }), s)).toBe(true);
    expect(matchKey(ev({ key: 's', metaKey: true }), s)).toBe(false);
  });

  it('shortcutsList formats modifier keys', () => {
    const shortcuts: Shortcut[] = [
      { key: 'k', mod: true, label: 'Palette', desc: 'd', run: () => undefined },
      { key: '/', label: 'Search', desc: 'd', run: () => undefined },
      { key: 's', shift: true, label: 'Star', desc: 'd', run: () => undefined },
      { key: 's', mod: true, shift: true, label: 'Starred', desc: 'd', run: () => undefined },
    ];
    const list = shortcutsList(shortcuts);
    expect(list[0].key).toBe('⌘/Ctrl+K');
    expect(list[1].key).toBe('/');
    expect(list[2].key).toBe('Shift+S');
    expect(list[3].key).toBe('⌘/Ctrl+Shift+S');
    expect(list.map((x) => x.label)).toEqual(['Palette', 'Search', 'Star', 'Starred']);
  });
});
