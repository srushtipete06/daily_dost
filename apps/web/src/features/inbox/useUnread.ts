import { useCallback, useEffect, useState } from 'react';
import { api } from '../../app/session';

interface ServerThread { leadId: string; unread: number }
interface InboxPage { threads: ServerThread[]; nextCursor: string | null }

/**
 * Personal unread counts come from the server (C19), since read markers are per user and not
 * synced. Offline, the last known counts stay on screen; nothing else depends on them.
 */
export function useUnread(enabled: boolean) {
  const [unread, setUnread] = useState<Record<string, number>>({});
  const [total, setTotal] = useState(0);

  const refresh = useCallback(async () => {
    if (!enabled || !navigator.onLine) return;
    try {
      const [page, badge] = await Promise.all([
        api<InboxPage>('/v1/inbox?filter=unread&limit=100'),
        api<{ threads: number; messages: number }>('/v1/inbox/unread'),
      ]);
      setUnread(Object.fromEntries(page.threads.map((t) => [t.leadId, t.unread])));
      setTotal(badge.threads);
    } catch { /* keep the last counts */ }
  }, [enabled]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), 30_000);
    const onFocus = () => void refresh();
    window.addEventListener('focus', onFocus);
    window.addEventListener('online', onFocus);
    return () => { window.clearInterval(timer); window.removeEventListener('focus', onFocus); window.removeEventListener('online', onFocus); };
  }, [refresh]);

  const markRead = useCallback(async (leadId: string) => {
    setUnread((u) => (u[leadId] ? { ...u, [leadId]: 0 } : u));
    try { await api(`/v1/inbox/${leadId}/read`, { method: 'POST', body: '{}' }); } catch { /* retried next time it opens */ }
    void refresh();
  }, [refresh]);

  return { unread, total, refresh, markRead };
}
