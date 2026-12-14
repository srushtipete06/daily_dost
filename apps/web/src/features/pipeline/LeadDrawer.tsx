import { useState } from 'react';
import { TEMPERATURES, can, leadScore, type Role } from '@simplecrm/shared';
import { engine, useChildRows, useRows } from '../../sync/store';
import { useStages } from '../../app/settings-context';
import type { Lead, Message, Note } from '../../app/types';
import { money } from '../../ui/format';
import { LostReasonDialog } from './LostReasonDialog';

const CSW_MS = 24 * 3600 * 1000;

export function LeadDrawer({ id, role, userId, onClose }: { id: string; role: Role; userId: string; onClose: () => void }) {
  const lead = useRows<Lead>('leads').find((l) => l.id === id);
  const notes = useChildRows<Note>('notes', id);
  const msgs = useChildRows<Message>('messages', id).sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? ''));
  const [note, setNote] = useState('');
  const [text, setText] = useState('');
  const { stages, lostStage, wonStage } = useStages();
  const [losing, setLosing] = useState(false);
  if (!lead) return null;

  const edit = can(role, 'lead:update');
  const set = (patch: Record<string, unknown>) => engine!.mutate('leads', id, patch);
  const score = leadScore({ ...lead, inboundLast7d: msgs.filter((m) => m.direction === 'in').length });
  const inWindow = !!lead.lastInboundAt && Date.now() - new Date(lead.lastInboundAt).getTime() < CSW_MS;
  const digits = (lead.phone ?? '').replace(/\D/g, '');

  return (
    <aside className="detail open" aria-label="Lead details">
      <button className="close" onClick={onClose} aria-label="Close">×</button>
      <div style={{ marginTop: 35 }}>
        <div className="avatar" style={{ width: 58, height: 58, fontSize: 22 }}>{lead.name[0]}</div>
        <h2 style={{ margin: '12px 0 3px' }}>{lead.name}</h2>
        <div style={{ color: 'var(--muted)' }}>{lead.company}</div>
        <div className="actions" style={{ margin: '15px 0' }}>
          {lead.phone && <a className="btn primary" href={`tel:${lead.phone}`}>Call</a>}
          {digits && <a className="btn" href={`https://wa.me/${digits}`} target="_blank" rel="noreferrer">WhatsApp app</a>}
          {lead.email && <a className="btn" href={`mailto:${lead.email}`}>Email</a>}
        </div>

        {/* The track skips the lost stage: it is an outcome, not a step forward. */}
        <div className="stage">{stages.filter((s) => s !== lostStage).map((s, i) =>
          <div key={s} className={i <= stages.indexOf(lead.stage) ? 'on' : ''} title={s} />)}</div>
        <div className="row-inline">
          <select disabled={!edit} value={lead.stage} aria-label="Stage" onChange={(e) => (e.target.value === lostStage ? setLosing(true) : void set({ stage: e.target.value }))}>
            {stages.map((s) => <option key={s}>{s}</option>)}
          </select>
          <select disabled={!edit} value={lead.temp} aria-label="Temperature" onChange={(e) => set({ temp: e.target.value })}>
            {TEMPERATURES.map((s) => <option key={s}>{s}</option>)}
          </select>
        </div>

        {lead.stage === lostStage && <div className="note"><b>Lost</b> — {(lead as Lead & { lostReason?: string | null }).lostReason || 'no reason recorded'}</div>}
        {lead.stage === wonStage && <div className="note"><b>Won</b> 🎉</div>}
        {losing && <LostReasonDialog leadName={lead.name} onCancel={() => setLosing(false)}
          onConfirm={(lostReason) => { void set({ stage: lostStage, lostReason }); setLosing(false); }} />}

        <div className="note"><b>Lead score: {score.score}/100</b><br /><small>{score.reasons.join(' · ')}</small></div>
        <div className="note"><b>Next action</b><br />{lead.nextAction ?? '—'}
          {lead.nextAction && can(role, 'task:create') && <><br /><br />
            <button className="btn primary" onClick={() => engine!.create('tasks', { title: lead.nextAction, dueAt: new Date(Date.now() + 3600_000).toISOString(), priority: 'normal', status: 'open', assigneeId: userId, leadId: id })}>Make this a task</button></>}
        </div>
        <div className="note"><b>Interested in</b><br />{lead.interest}<br /><br /><b>Potential</b><br />{money(lead.valueMinor, lead.currency)}</div>

        <div className="note"><b>WhatsApp</b>
          <div className="chat">{msgs.map((m) => (
            <div key={m.id} className={`bubble ${m.direction}`}>{m.body}<small>{m.direction === 'out' ? m.status : 'received'}{m.error ? ` · ${m.error}` : ''}</small></div>))}
            {!msgs.length && <small>No messages yet.</small>}</div>
          {can(role, 'message:send') && (
            <form className="row-inline" onSubmit={(e) => { e.preventDefault(); if (!text.trim()) return; void engine!.create('messages', { leadId: id, body: text.trim(), templateName: null, templateVars: null }); setText(''); }}>
              <input value={text} onChange={(e) => setText(e.target.value)} placeholder={inWindow ? 'Type a reply…' : 'Outside 24h window: use a template'} disabled={!inWindow} aria-label="Message" />
              <button className="btn primary" disabled={!inWindow}>Send</button>
            </form>)}
          {!inWindow && <small>Free-form replies are allowed for 24h after the customer messages. Template sending is available from Marketing.</small>}
        </div>

        <div className="note"><b>Notes</b>
          {notes.map((n) => <div key={n.id} style={{ marginTop: 8 }}>{n.body}</div>)}
          {can(role, 'note:create') && (
            <form className="row-inline" style={{ marginTop: 10 }} onSubmit={(e) => { e.preventDefault(); if (!note.trim()) return; void engine!.create('notes', { leadId: id, body: note.trim(), kind: 'note', authorId: userId }); setNote(''); }}>
              <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Add a note…" aria-label="Add note" /><button className="btn">Add</button>
            </form>)}
        </div>
        <div className="note"><b>Contact</b><br />📞 {lead.phone ?? '—'}</div>
      </div>
    </aside>
  );
}
