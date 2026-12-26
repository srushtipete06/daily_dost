import { useState } from 'react';
import { Modal } from '../ui/Modal';
import { shortcutsList, type Shortcut } from './keyboard-shortcuts';

/**
 * B21 · Keyboard-shortcuts help, opened with `?`. Lists every global shortcut in plain
 * language so people can discover them without a mouse.
 */
export function ShortcutsHelp({ shortcuts, onClose }: { shortcuts: Shortcut[]; onClose: () => void }) {
  const [open, setOpen] = useState(true);
  if (!open) return null;
  return (
    <Modal title="Keyboard shortcuts" onClose={onClose}>
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 'var(--t-sm)' }}>
        <thead>
          <tr style={{ textAlign: 'left', color: 'var(--muted)', marginBottom: 'var(--s2)' }}>
            <th style={{ padding: '6px 0' }}>Shortcut</th>
            <th style={{ padding: '6px 0' }}>Does</th>
          </tr>
        </thead>
        <tbody>
          {shortcutsList(shortcuts).map((s) => (
            <tr key={s.label} style={{ borderBottom: '1px solid var(--line)' }}>
              <td style={{ padding: '8px 0', fontFamily: 'var(--font)', color: 'var(--ink)' }}>
                <kbd style={{ border: '1px solid var(--line-strong)', background: 'var(--surface)', borderRadius: '4px', padding: '2px 6px', marginRight: '6px' }}>{s.key}</kbd>
                {s.label}
              </td>
              <td style={{ padding: '8px 0', color: 'var(--muted)' }}>{s.desc}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div style={{ marginTop: 'var(--s4)', display: 'flex', gap: 'var(--s2)', justifyContent: 'flex-end' }}>
        <button className="btn" type="button" onClick={() => { setOpen(false); onClose(); }}>
          Close
        </button>
      </div>
    </Modal>
  );
}
