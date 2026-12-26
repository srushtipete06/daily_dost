import type { Lead, Task } from '../../app/types';
import { useSession } from '../../app/session-context';
import { can } from '@simplecrm/shared';
import { engine, useRows } from '../../sync/store';
import { dateTime } from '../../ui/format';
import { EmptyState } from '../../ui/EmptyState';
import { emptyListCopy } from '../../sync/state-copy';

/** M5 · Task list. */
export function TaskList() {
  const role = useSession().user.role;
  const canEdit = can(role, 'task:update');
  const tasks = useRows<Task>('tasks');
  const leads = useRows<Lead>('leads');
  const sorted = [...tasks].sort((a, b) => (a.dueAt ?? '9').localeCompare(b.dueAt ?? '9'));

  return (
    <section>
      <h1>Tasks</h1>
      <div className="sub">Simple list of what needs to get done.</div>
      <div className="panel">
        {sorted.map((t) => (
          <div className="row" key={t.id}>
            <div className="person">
              <input type="checkbox" disabled={!canEdit} checked={t.status === 'done'}
                onChange={() => void engine!.mutate('tasks', t.id, { status: t.status === 'done' ? 'open' : 'done' })}
                aria-label={`Complete ${t.title}`} />
              <div>
                <b style={t.status === 'done' ? { textDecoration: 'line-through', color: 'var(--muted)' } : undefined}>{t.title}</b>
                <small>{leads.find((l) => l.id === t.leadId)?.company ?? ''}</small>
              </div>
            </div>
            <span className="pill">{dateTime(t.dueAt)}</span>
          </div>))}
        {!sorted.length && <EmptyState {...emptyListCopy('task', false)} />}
      </div>
    </section>
  );
}
