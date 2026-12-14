import { useMemo, useState } from 'react';
import { can, planStageMove } from '@simplecrm/shared';
import { useOpenLead, useSearchQuery } from '../../app/navigation';
import { useSession } from '../../app/session-context';
import { useStages } from '../../app/settings-context';
import type { Lead } from '../../app/types';
import { engine, useRows } from '../../sync/store';
import { money } from '../../ui/format';
import { LostReasonDialog } from './LostReasonDialog';

const DRAG_TYPE = 'application/x-simplecrm-lead';

/**
 * M4c · B7 · Pipeline board. A16: the columns are the workspace's own stages, so a builder's
 * "Site visit" and a dealer's "Test drive" need no code.
 *
 * Drag a card to another column to move it. The move is written to the device first (the sync
 * engine is local-first), so it is instant, works with the network off, and goes up on the next
 * sync. Every move — drag, or the keyboard select on each card — goes through `planStageMove`,
 * so they obey the same guard: real stages only, only with permission, and the lost stage only
 * with a reason (B9).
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

  const [losing, setLosing] = useState<Lead | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [notice, setNotice] = useState('');

  const move = (l: Lead, to: string) => {
    const plan = planStageMove(l as Lead & { lostReason?: string | null }, to, { stages, lostStage }, canEdit);
    if (plan.action === 'move') {
      engine!.mutate('leads', l.id, plan.patch).catch((e: Error) => setNotice(e.message)); // B3: e.g. offline window ran out
      setNotice('');
    } else if (plan.action === 'ask_reason') setLosing(l);
    else if (plan.action === 'refuse') setNotice(plan.why);
  };

  return (
    <section>
      <h1>Pipeline</h1>
      <div className="sub">See where your opportunities are.{canEdit && ' Drag a card to move it.'}</div>
      {notice && <div className="note" role="status">{notice}</div>}
      <div className="board">
        {stages.map((s) => {
          const items = leads.filter((l) => l.stage === s);
          return (
            <div key={s} className={`col ${over === s ? 'drop' : ''}`} role="region" aria-label={`${s}, ${items.length} lead${items.length === 1 ? '' : 's'}`}
              onDragOver={(e) => { if (canEdit && e.dataTransfer.types.includes(DRAG_TYPE)) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; setOver(s); } }}
              onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(null); }}
              onDrop={(e) => {
                e.preventDefault(); setOver(null);
                const lead = all.find((l) => l.id === e.dataTransfer.getData(DRAG_TYPE));
                if (lead) move(lead, s);
              }}>
              <h3>{s}<span>{items.length} · {money(items.reduce((n, l) => n + l.valueMinor, 0))}</span></h3>
              {items.map((l) => (
                <div className="card" key={l.id} role="button" tabIndex={0} draggable={canEdit}
                  aria-roledescription={canEdit ? 'draggable lead' : undefined}
                  onDragStart={(e) => { e.dataTransfer.setData(DRAG_TYPE, l.id); e.dataTransfer.effectAllowed = 'move'; }}
                  onDragEnd={() => setOver(null)}
                  onClick={() => openLead(l.id)} onKeyDown={(e) => e.key === 'Enter' && openLead(l.id)}>
                  <b>{l.name}</b><small>{l.company}</small>
                  {canEdit && (
                    <select aria-label={`Move ${l.name} to stage`} value={l.stage} onClick={(e) => e.stopPropagation()}
                      onKeyDown={(e) => e.stopPropagation()} onChange={(e) => move(l, e.target.value)}>
                      {stages.map((x) => <option key={x}>{x}</option>)}
                    </select>)}
                </div>))}
              {!items.length && <div className="col-empty">{canEdit ? 'Drop a lead here' : 'No leads'}</div>}
            </div>);
        })}
      </div>
      {losing && <LostReasonDialog leadName={losing.name} onCancel={() => setLosing(null)}
        onConfirm={(lostReason) => { void engine!.mutate('leads', losing.id, { stage: lostStage, lostReason }); setLosing(null); }} />}
    </section>
  );
}
