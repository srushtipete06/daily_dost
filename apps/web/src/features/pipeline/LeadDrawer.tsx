import { useMemo, useState } from 'react';
import { TEMPERATURES, buildTimeline, can, leadScore, planStageMove, type Role } from '@simplecrm/shared';
import { useStages } from '../../app/settings-context';
import type { Lead, Message, Note, Task } from '../../app/types';
import { engine, useChildRows, useRows } from '../../sync/store';
import { money } from '../../ui/format';
import { LostReasonDialog } from './LostReasonDialog';
import { aiCall, AiError } from '../../app/ai';
import { NextSteps } from './NextSteps';

const CSW_MS = 24 * 3600 * 1000;
const when = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
const toLocalInput = (iso?: string | null) => {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};

type Lead360 = Lead & { lostReason?: string | null; nextActionAt?: string | null };

/**
 * M4c · B8 · Lead 360. Everything about one lead on one screen: who they are, what to do next,
 * one-tap actions, and a single timeline of notes, calls, WhatsApp, stage changes and tasks.
 *
 * The timeline is built on the device from its own copy (`buildTimeline`), so it is complete
 * offline, and it is ordered by when each thing happened, not when it reached this device: a
 * call logged offline on Monday stays on Monday after Wednesday's sync.
 */
export function LeadDrawer({ id, role, userId, onClose }: { id: string; role: Role; userId: string; onClose: () => void }) {
  const lead = useRows<Lead360>('leads').find((l) => l.id === id);
  const notes = useChildRows<Note>('notes', id);
  const msgs = useChildRows<Message>('messages', id);
  const history = useChildRows<Record<string, unknown> & { id: string; _clocks: Record<string, string> }>('leadStageHistory', id);
  const tasks = useChildRows<Task>('tasks', id);
  const { stages, lostStage, wonStage } = useStages();
  const [losing, setLosing] = useState(false);
  const [panel, setPanel] = useState<'none' | 'note' | 'call' | 'task'>('none');
  const [text, setText] = useState('');
  const [taskDue, setTaskDue] = useState('');
  const [reply, setReply] = useState('');
  const [notice, setNotice] = useState('');
  const [ideas, setIdeas] = useState<{ summary: string; replies: string[] } | null>(null);
  const [ideasMsg, setIdeasMsg] = useState('');

  const timeline = useMemo(
    () => buildTimeline({ notes: notes as never, messages: msgs as never, stageHistory: history as never, tasks: tasks as never }),
    [notes, msgs, history, tasks]);

  if (!lead) return null;

  const edit = can(role, 'lead:update');
  const set = (patch: Record<string, unknown>) => engine!.mutate('leads', id, patch).catch((e: Error) => setNotice(e.message));
  const moveTo = (to: string) => {
    const plan = planStageMove(lead, to, { stages, lostStage }, edit);
    if (plan.action === 'move') void set(plan.patch);
    else if (plan.action === 'ask_reason') setLosing(true);
    else if (plan.action === 'refuse') setNotice(plan.why);
  };
  const score = leadScore({ ...lead, inboundLast7d: msgs.filter((m) => m.direction === 'in').length });
  const inWindow = !!lead.lastInboundAt && Date.now() - new Date(lead.lastInboundAt).getTime() < CSW_MS;
  const digits = (lead.phone ?? '').replace(/\D/g, '');
  const openTasks = tasks.filter((t) => t.status !== 'done');

  const submitPanel = async () => {
    const body = text.trim();
    if (!body) return;
    try {
      if (panel === 'task') {
        await engine!.create('tasks', {
          title: body, dueAt: taskDue ? new Date(taskDue).toISOString() : null, priority: 'normal', status: 'open', assigneeId: userId, leadId: id,
        });
      } else {
        await engine!.create('notes', { leadId: id, body, kind: panel === 'call' ? 'call' : 'note', authorId: userId });
      }
      setText(''); setTaskDue(''); setPanel('none'); setNotice('');
    } catch (e) { setNotice((e as Error).message); }
  };

  return (
    <aside className="detail open" aria-label={`${lead.name}, lead details`}>
      <button className="close" onClick={onClose} aria-label="Close">×</button>
      <div style={{ marginTop: 35 }}>
        <div className="avatar" style={{ width: 58, height: 58, fontSize: 22 }} aria-hidden="true">{lead.name[0]}</div>
        <h2 style={{ margin: '12px 0 3px' }}>{lead.name}</h2>
        <div style={{ color: 'var(--muted)' }}>{[lead.company, lead.interest].filter(Boolean).join(' · ')}</div>

        {/* The track skips the lost stage: it is an outcome, not a step forward. */}
        <div className="stage" aria-hidden="true">{stages.filter((s) => s !== lostStage).map((s, i) =>
          <div key={s} className={i <= stages.indexOf(lead.stage) ? 'on' : ''} title={s} />)}</div>
        <div className="row-inline">
          <select disabled={!edit} value={lead.stage} aria-label="Stage" onChange={(e) => moveTo(e.target.value)}>
            {stages.map((s) => <option key={s}>{s}</option>)}
          </select>
          <select disabled={!edit} value={lead.temp} aria-label="Temperature" onChange={(e) => void set({ temp: e.target.value })}>
            {TEMPERATURES.map((s) => <option key={s}>{s}</option>)}
          </select>
        </div>
        {lead.stage === lostStage && <div className="note"><b>Lost</b> — {lead.lostReason || 'no reason recorded'}</div>}
        {lead.stage === wonStage && <div className="note"><b>Won</b> 🎉</div>}
        {notice && <div className="note" role="status">{notice}</div>}

        <div className="quick" role="group" aria-label="Quick actions">
          {lead.phone && <a className="btn primary" href={`tel:${lead.phone}`}>Call</a>}
          {digits && <a className="btn" href={`https://wa.me/${digits}`} target="_blank" rel="noreferrer">WhatsApp</a>}
          {lead.email && <a className="btn" href={`mailto:${lead.email}`}>Email</a>}
          {can(role, 'note:create') && <button className="btn" aria-pressed={panel === 'call'} onClick={() => setPanel(panel === 'call' ? 'none' : 'call')}>Log a call</button>}
          {can(role, 'note:create') && <button className="btn" aria-pressed={panel === 'note'} onClick={() => setPanel(panel === 'note' ? 'none' : 'note')}>Add note</button>}
          {can(role, 'task:create') && <button className="btn" aria-pressed={panel === 'task'} onClick={() => setPanel(panel === 'task' ? 'none' : 'task')}>Add task</button>}
          {edit && lead.stage !== wonStage && <button className="btn ghost" onClick={() => moveTo(wonStage)}>Mark won</button>}
          {edit && lead.stage !== lostStage && <button className="btn" onClick={() => moveTo(lostStage)}>Mark lost</button>}
        </div>

        {panel !== 'none' && (
          <form className="form note" onSubmit={(e) => { e.preventDefault(); void submitPanel(); }}>
            <label htmlFor="l360-text">{panel === 'call' ? 'What was said?' : panel === 'task' ? 'Task' : 'Note'}</label>
            {panel === 'task'
              ? <input id="l360-text" autoFocus value={text} onChange={(e) => setText(e.target.value)} placeholder="e.g. Send the revised quote" maxLength={300} />
              : <textarea id="l360-text" autoFocus rows={3} value={text} onChange={(e) => setText(e.target.value)} maxLength={5000} />}
            {panel === 'task' && (<><label htmlFor="l360-due">Due</label>
              <input id="l360-due" type="datetime-local" value={taskDue} onChange={(e) => setTaskDue(e.target.value)} /></>)}
            <div className="actions">
              <button type="button" className="btn" onClick={() => setPanel('none')}>Cancel</button>
              <button className="btn primary" disabled={!text.trim()}>Save</button>
            </div>
          </form>)}

        {/* B16 · C21: suggested next steps, AI or rules or this device (C25) */}
        <NextSteps lead={lead as never} />

        <div className="note">
          <b>Next action</b>
          {edit
            ? (
              <form key={`${lead.nextAction ?? ""}|${lead.nextActionAt ?? ""}`} className="form" style={{ marginTop: 8 }} onSubmit={(e) => e.preventDefault()}>
                <input aria-label="Next action" defaultValue={lead.nextAction ?? ''} placeholder="What should happen next?" maxLength={300}
                  onBlur={(e) => e.target.value.trim() !== (lead.nextAction ?? '') && void set({ nextAction: e.target.value.trim() || null })} />
                <input aria-label="Next action date" type="datetime-local" defaultValue={toLocalInput(lead.nextActionAt)}
                  onBlur={(e) => {
                    const iso = e.target.value ? new Date(e.target.value).toISOString() : null;
                    if (iso !== (lead.nextActionAt ?? null)) void set({ nextActionAt: iso });
                  }} />
              </form>)
            : <><br />{lead.nextAction ?? '—'}</>}
          {lead.nextAction && can(role, 'task:create') && (
            <button className="btn" style={{ marginTop: 8 }} onClick={() => void engine!.create('tasks', {
              title: lead.nextAction, dueAt: lead.nextActionAt ?? new Date(Date.now() + 3600_000).toISOString(),
              priority: 'normal', status: 'open', assigneeId: userId, leadId: id,
            })}>Make this a task</button>)}
          {openTasks.length > 0 && <div style={{ marginTop: 8 }}><small>{openTasks.length} open task{openTasks.length === 1 ? '' : 's'} on this lead</small></div>}
        </div>

        <div className="note"><b>Lead score: {score.score}/100</b><br /><small>{score.reasons.join(' · ')}</small></div>

        {can(role, 'message:send') && (
          <div className="note"><b>WhatsApp reply</b> {msgs.length > 0 && <a className="btn ghost" href={`#/inbox?lead=${id}`}>Open conversation</a>}
            <form className="row-inline" onSubmit={(e) => {
              e.preventDefault(); if (!reply.trim()) return;
              engine!.create('messages', { leadId: id, body: reply.trim(), templateName: null, templateVars: null })
                .then(() => setReply('')).catch((x: Error) => setNotice(x.message));
            }}>
              <input value={reply} onChange={(e) => setReply(e.target.value)} placeholder={inWindow ? 'Type a reply…' : 'Outside 24h window: use a template'} disabled={!inWindow} aria-label="WhatsApp reply" />
              <button className="btn primary" disabled={!inWindow}>Send</button>
            </form>
            {msgs.length > 0 && (
              <div style={{ marginTop: 8 }}>
                <button className="btn ghost" onClick={async () => {
                  setIdeasMsg(''); setIdeas(null);
                  try { setIdeas(await aiCall('/v1/marketing/ai/reply-suggestions', { leadId: id })); }
                  catch (e) { setIdeasMsg(e instanceof AiError ? e.message : 'Could not get reply ideas.'); }
                }}>Suggest replies</button>
                {ideasMsg && <div><small>{ideasMsg}</small></div>}
                {ideas && (
                  <div aria-live="polite"><small>{ideas.summary}</small>
                    {ideas.replies.map((r) => (
                      <div key={r} className="row-inline" style={{ marginTop: 6 }}>
                        <span style={{ flex: 1 }}>{r}</span>
                        <button className="btn" disabled={!inWindow} onClick={() => setReply(r)}>Use</button>
                      </div>))}
                    <small>Ideas only: you edit and send.</small>
                  </div>)}
              </div>)}
            {!inWindow && <small>Free-form replies are allowed for 24h after the customer messages. Template sending is available from Marketing.</small>}
          </div>)}

        <div className="note">
          <b>Timeline</b>
          {timeline.length
            ? (
              <ol className="timeline" aria-label="Lead timeline, newest first">
                {timeline.map((ev) => (
                  <li key={ev.key} className={ev.kind}>
                    <time dateTime={new Date(ev.at).toISOString()}>{ev.at ? when.format(ev.at) : ''}</time>
                    <b>{ev.title}</b>
                    {ev.detail && <div className="detail-text">{ev.kind === 'task' && ev.detail.startsWith('due ') ? `due ${when.format(Date.parse(ev.detail.slice(4)))}` : ev.detail}</div>}
                  </li>))}
              </ol>)
            : <div><small>Nothing yet. Log a call or add a note to start the history.</small></div>}
        </div>

        <div className="note">
          <b>Details</b><br />
          📞 {lead.phone ?? '—'}{lead.email ? <><br />✉️ {lead.email}</> : null}
          <br />Potential: {money(lead.valueMinor, lead.currency)}
          {lead.source && <><br />Source: {lead.source}</>}
          {(lead.tags ?? []).length > 0 && <><br />{lead.tags!.map((t) => <span key={t} className="chip">#{t}</span>)}</>}
        </div>
      </div>
      {losing && <LostReasonDialog leadName={lead.name} onCancel={() => setLosing(false)}
        onConfirm={(lostReason) => { void set({ stage: lostStage, lostReason }); setLosing(false); }} />}
    </aside>
  );
}
