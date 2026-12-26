import { useState } from 'react';
import type { SyncStatus } from '@simplecrm/sync';
import { dismissRejected, retryRejected, syncNow, useRejections, useSyncState } from './store';
import { ConflictInbox } from './ConflictInbox';
import { EmptyState, ErrorState } from '../ui/EmptyState';
import { syncErrorCopy, rejectionCopy } from './state-copy';

const STATUS_LABEL: Record<SyncStatus, string> = {
  idle: 'Up to date',
  syncing: 'Syncing…',
  offline: 'Offline',
  error: 'Sync problem',
  upgrade: 'Update required',
  wiped: 'Local data cleared',
};

const REJECTION_REASON: Record<string, string> = {
  forbidden: 'Your account is not allowed to make this change.',
  invalid: 'The server rejected this change because its data is invalid.',
  clock: 'This change has an invalid or out-of-date clock.',
  unknown_entity: 'This change uses data the server does not recognize.',
  scope: 'You no longer have access to the record.',
  offline_expired: "This change was not saved because this computer's offline window expired. Connect before making it again.",
};

export function syncStatusLabel(status: SyncStatus): string {
  return STATUS_LABEL[status];
}

function reasonText(reason: string): string {
  return REJECTION_REASON[reason] ?? `The server rejected this change (${reason}).`;
}

export function SyncCenter() {
  const sync = useSyncState();
  const records = useRejections();
  const [workingId, setWorkingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const active = records.filter((record) => ['open', 'retrying', 'uncertain'].includes(record.status));
  const history = records.filter((record) => ['retried', 'dismissed'].includes(record.status));

  const runAction = async (id: string, action: () => Promise<unknown>) => {
    setWorkingId(id);
    setActionError(null);
    try {
      await action();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'Unable to update the rejected change');
    } finally {
      setWorkingId(null);
    }
  };

  return (
    <div className="sync-center">
      <span className="syncbar" title={`${sync.pending} change(s) waiting to sync`}>
        <span className={`dot ${sync.status}`} />
        <span role="status" aria-live="polite" aria-atomic="true">{syncStatusLabel(sync.status)}</span>
        {sync.pending > 0 && ` · ${sync.pending} pending`}
      </span>

      {sync.status === 'error' && (
        <ErrorState {...syncErrorCopy('error', sync.pending)}
          action={{ label: 'Sync now', onClick: () => void syncNow().catch(() => undefined) }} />
      )}

      {sync.status === 'upgrade' && (
        <p className="note" role="alert">
          {sync.upgradeMessage || 'This app needs an update before it can sync.'}
          {' '}Your pending changes remain saved on this device.
        </p>
      )}
      {sync.progress?.phase === 'initial'
        && sync.progress.state !== 'complete'
        && sync.progress.state !== 'wiped' && (
        <p className="sync-progress" role="status" aria-live="polite">
          {sync.progress.state === 'interrupted'
            ? `Initial sync interrupted after ${sync.progress.rowsProcessed} changes at cursor ${sync.progress.cursor}.`
            : `Initial sync: ${sync.progress.rowsProcessed} changes across ${sync.progress.pagesProcessed} pages; cursor ${sync.progress.cursor}${sync.progress.resumed ? ' · resumed' : ''}${sync.progress.hasMore ? ' · more pages are being loaded' : ''}.`}
        </p>
      )}
      {sync.rejectionRecoveryError && <p className="err" role="alert">{sync.rejectionRecoveryError}</p>}

      <details className="sync-section" open={active.length > 0}>
        <summary>Rejected changes ({active.length})</summary>
        {actionError && <p className="err" role="alert">{actionError}</p>}
        {active.length === 0 ? <EmptyState {...rejectionCopy(active.length, history.length)} /> : (
          <ul className="sync-list">
            {active.map((record) => {
              const fields = Object.keys(record.mutation.patch ?? {});
              return (
                <li key={record.id}>
                  <p><strong>{record.mutation.entity}</strong>: {reasonText(record.reason)}</p>
                  <p className="sync-muted">
                    {record.mutation.op === 'delete' ? 'Delete' : `Fields: ${fields.join(', ') || 'change'}`}
                    {' · '}Saved {new Date(record.createdAt).toLocaleString()}
                    {record.status === 'uncertain' && ' · Retry outcome unknown; review the record before retrying.'}
                    {record.status === 'retrying' && ' · Retry is being queued.'}
                  </p>
                  <div className="actions">
                    <button
                      className="btn"
                      type="button"
                      disabled={record.status === 'retrying' || workingId === record.id}
                      onClick={() => void runAction(record.id, () => retryRejected(record.id))}
                    >
                      {record.status === 'retrying' || workingId === record.id ? 'Retrying…' : 'Retry saved change'}
                    </button>
                    <button
                      className="btn"
                      type="button"
                      disabled={record.status === 'retrying' || workingId === record.id}
                      onClick={() => void runAction(record.id, () => dismissRejected(record.id))}
                    >
                      Dismiss
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        {history.length > 0 && (
          <details>
            <summary>Rejection history ({history.length})</summary>
            <ul className="sync-list">
              {history.map((record) => (
                <li key={record.id}>
                  <strong>{record.mutation.entity}</strong>: {reasonText(record.reason)}
                  <span className="sync-muted"> · {record.status}</span>
                </li>
              ))}
            </ul>
          </details>
        )}
      </details>

      <details className="sync-section">
        <summary>Conflict history</summary>
        <ConflictInbox />
      </details>
    </div>
  );
}
