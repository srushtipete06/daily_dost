import { useCallback, useEffect, useState } from 'react';
import { fetchConflicts, formatConflictValue, type ConflictRecord } from './conflicts';
import { EmptyState } from '../ui/EmptyState';
import { conflictCopy } from './state-copy';

export function ConflictInbox() {
  const [items, setItems] = useState<ConflictRecord[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (nextCursor?: string, append = false) => {
    setLoading(true);
    setError(null);
    try {
      const page = await fetchConflicts(nextCursor);
      setItems((current) => append
        ? [...current, ...page.items.filter((item) => !current.some((existing) => existing.id === item.id))]
        : page.items);
      setCursor(page.nextCursor);
      setHasMore(page.hasMore);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to load conflict history');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  return (
    <section aria-labelledby="conflict-heading">
      <h3 id="conflict-heading">Conflict history</h3>
      {loading && <p role="status">Loading conflict history…</p>}
      {error && <p className="err" role="alert">{error}</p>}
      {!loading && !error && items.length === 0 && <EmptyState {...conflictCopy(false)} />}
      <ul className="sync-list">
        {items.map((item) => (
          <li key={item.id}>
            <p>
              <strong>{item.entity}.{item.field}</strong> had a concurrent edit at{' '}
              <time dateTime={item.timestamp}>{new Date(item.timestamp).toLocaleString()}</time>.
            </p>
            <details>
              <summary>View overwritten value</summary>
              <pre>{formatConflictValue(item.losingValue)}</pre>
            </details>
          </li>
        ))}
      </ul>
      {hasMore && cursor && (
        <button className="btn" type="button" disabled={loading} onClick={() => void load(cursor, true)}>
          Load more conflicts
        </button>
      )}
      {error && (
        <button className="btn" type="button" disabled={loading} onClick={() => void load()}>
          Retry loading conflicts
        </button>
      )}
    </section>
  );
}
