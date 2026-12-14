import { useMemo, useState } from 'react';
import { can } from '@simplecrm/shared';
import { useOpenLead, useSearchQuery } from '../../app/navigation';
import { useSession } from '../../app/session-context';
import { useStages } from '../../app/settings-context';
import type { Lead } from '../../app/types';
import { engine, useRows } from '../../sync/store';
import { money } from '../../ui/format';
import { LostReasonDialog } from './LostReasonDialog';

/**
 * M4c · Pipeline board. A16: the columns are the workspace's own stages, so a builder's
 * "Site visit" and a dealer's "Test drive" need no code. B7 replaces the <select> with
 * drag-and-drop.
 */
export function Pipeline() {
  const role = useSession().user.role;
  const { stages, lostStage } = useStages();
  const canEdit = can(role, 'lead:update');
  const [, openLead] = useOpenLead();
  const [q] = useSearchQuery();
  const all = useRows<Lead>('leads');
  const leads = useMemo(() => {
    const s = q.trim().toLowerCase();
    return s ? all.filter((l) => `${l.name} ${l.company ?? ''} ${l.interest ?? ''}`.toLowerCase().includes(s)) : all;
  }, [all, q]);
  // B9: moving a card to the lost stage asks why first; nothing moves until it is answered.
  const [losing, setLosing] = useState<Lead | null>(null);

  return (
    <section>
      <h1>Pipeline</h1>
      <div className="sub">See where your opportunities are.</div>
      <div className="board">
        {stages.map((s) => {
          const items = leads.filter((l) => l.stage === s);
          return (
            <div className="col" key={s}>
              <h3>{s}<span>{money(items.reduce((n, l) => n + l.valueMinor, 0))}</span></h3>
              {items.map((l) => (
                <div className="card" key={l.id} onClick={() => openLead(l.id)} role="button" tabIndex={0}
                  onKeyDown={(e) => e.key === 'Enter' && openLead(l.id)}>
                  <b>{l.name}</b><small>{l.company}</small>
                  {canEdit && (
                    <select aria-label={`Move ${l.name} to stage`} value={l.stage} onClick={(e) => e.stopPropagation()}
                      onChange={(e) => (e.target.value === lostStage
                        ? setLosing(l)
                        : void engine!.mutate('leads', l.id, { stage: e.target.value }))}>
                      {stages.map((x) => <option key={x}>{x}</option>)}
                    </select>)}
                </div>))}
            </div>);
        })}
      </div>
      {losing && <LostReasonDialog leadName={losing.name} onCancel={() => setLosing(null)}
        onConfirm={(lostReason) => { void engine!.mutate('leads', losing.id, { stage: lostStage, lostReason }); setLosing(null); }} />}
    </section>
  );
}
