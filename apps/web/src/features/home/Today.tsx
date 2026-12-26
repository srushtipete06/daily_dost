import { leadScore } from '@simplecrm/shared';
import { useOpenLead } from '../../app/navigation';
import { useSession } from '../../app/session-context';
import { useStages } from '../../app/settings-context';
import type { Lead, Task } from '../../app/types';
import { useRows } from '../../sync/store';
import { money, initial } from '../../ui/format';
import { EmptyState } from '../../ui/EmptyState';
import { emptyListCopy } from '../../sync/state-copy';

const endOfToday = () => { const d = new Date(); d.setHours(23, 59, 59, 999); return d.getTime(); };
const greeting = () => { const h = new Date().getHours(); return h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening'; };

/** M5 · Home. Counts are derived locally today; A18 replaces them with server-computed figures. */
export function Today() {
  const name = useSession().user.name;
  const { open: openStageNames } = useStages();
  const [, openLead] = useOpenLead();
  const leads = useRows<Lead>('leads');
  const tasks = useRows<Task>('tasks');

  const open = leads.filter((l) => openStageNames.includes(l.stage));
  const due = tasks.filter((t) => t.status === 'open' && t.dueAt && new Date(t.dueAt).getTime() <= endOfToday());
  const potential = open.reduce((n, l) => n + (l.valueMinor || 0), 0);
  const hot = open.map((l) => ({ l, s: leadScore(l) })).sort((a, b) => b.s.score - a.s.score).slice(0, 5);

  return (
    <section>
      <h1>{greeting()}, {name.split(' ')[0]} 👋</h1>
      <div className="sub">Here are the few things worth doing today.</div>
      <div className="stats">
        <div className="stat"><b>{due.length}</b><span>Things to do today</span></div>
        <div className="stat"><b>{open.length}</b><span>Active leads</span></div>
        <div className="stat"><b>{money(potential)}</b><span>Potential sales</span></div>
      </div>
      <div className="layout">
        <div className="panel"><h2>Today</h2>
          {due.map((t) => (
            <div className="row" key={t.id}>
              <b>{t.title}</b>
              <span className="pill today">{new Date(t.dueAt!) < new Date() ? 'Overdue' : 'Today'}</span>
            </div>))}
          {!due.length && <EmptyState {...emptyListCopy('task', false)} title="Nothing pending 🎉" description="You're caught up — no tasks due today." />}
        </div>
        <div className="panel"><h2>Leads needing attention</h2>
          {hot.map(({ l, s }) => (
            <div className="row" key={l.id}>
              <div className="person">
                <div className="avatar" aria-hidden="true">{initial(l.name)}</div>
                <div><b>{l.name}</b><small title={s.reasons.join(', ')}>Score {s.score} · {l.nextAction ?? 'No next action'}</small></div>
              </div>
              <button className="btn ghost" onClick={() => openLead(l.id)}>Open<span className="sr-only"> {l.name}</span></button>
            </div>))}
          {!hot.length && <EmptyState {...emptyListCopy('lead', false)} title="No active leads yet." description="Your open leads will show here." />}
        </div>
      </div>
    </section>
  );
}
