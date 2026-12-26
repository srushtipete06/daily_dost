import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import { can } from '@simplecrm/shared';
import { useSession } from '../../app/session-context';
import type { Lead, Message } from '../../app/types';
import { engine, useRows, useSyncState } from '../../sync/store';
import { buildThreads, matchesQuery, replyWindow, threadMessages, tickFor } from './threads';
import { useUnread } from './useUnread';

const time = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
const day = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' });
const short = (ms: number) => (Date.now() - ms < 86_400_000 ? time.format(ms) : day.format(ms));

/** B14 · Global WhatsApp inbox with the per-lead thread beside it (`/inbox?lead=<id>` opens one). */
export function Inbox() {
  const session = useSession();
  const role = session.user.role;
  const messages = useRows<Message>('messages');
  const leads = useRows<Lead>('leads');
  const sync = useSyncState();
  const offline = sync.status === 'offline' || !navigator.onLine;
  const [params, setParams] = useSearchParams();
  const selected = params.get('lead');
  const [q, setQ] = useState('');
  const [onlyUnread, setOnlyUnread] = useState(false);
  const { unread, total, markRead } = useUnread(true);

  const threads = useMemo(() => buildThreads(messages, leads), [messages, leads]);
  const shown = threads.filter((t) => matchesQuery(t, q) && (!onlyUnread || (unread[t.lead.id] ?? 0) > 0));

  useEffect(() => { if (selected && (unread[selected] ?? 0) > 0) void markRead(selected); }, [selected, unread, markRead]);

  return (
    <div className="inbox">
      <section className="inbox-list" aria-label="Conversations">
        <div className="inbox-head">
          <h1>Inbox {total > 0 && <span className="pill" aria-label={`${total} unread conversations`}>{total}</span>}</h1>
          <input type="search" placeholder="Search name, number, message" aria-label="Search conversations" value={q} onChange={(e) => setQ(e.target.value)} />
          <label className="row-inline"><input type="checkbox" checked={onlyUnread} onChange={(e) => setOnlyUnread(e.target.checked)} /> Unread only</label>
        </div>
        {shown.length === 0
          ? <p className="empty"><small>{threads.length ? 'No conversation matches.' : 'No WhatsApp conversations yet. They appear here when a customer messages you.'}</small></p>
          : (
            <ul role="list">
              {shown.map((t) => {
                const n = unread[t.lead.id] ?? 0;
                const tick = tickFor(t.last, offline);
                return (
                  <li key={t.lead.id}>
                    <button className={`thread${selected === t.lead.id ? ' active' : ''}${n ? ' unread' : ''}`}
                      aria-current={selected === t.lead.id ? 'true' : undefined}
                      onClick={() => setParams({ lead: t.lead.id })}>
                      <span className="thread-top"><b>{t.lead.name}</b><time dateTime={new Date(t.lastAt).toISOString()}>{short(t.lastAt)}</time></span>
                      <span className="thread-bottom">
                        <span className="preview">{tick && <span className={`tick ${tick.tone}`} aria-label={tick.label}>{tick.icon} </span>}{t.last.body || '[template]'}</span>
                        {n > 0 && <span className="pill" aria-label={`${n} unread`}>{n}</span>}
                      </span>
                    </button>
                  </li>);
              })}
            </ul>)}
      </section>
      {selected
        ? <Thread key={selected} leadId={selected} lead={leads.find((l) => l.id === selected)} messages={messages}
            canSend={can(role, 'message:send')} offline={offline} lastInboundAt={threads.find((t) => t.lead.id === selected)?.lastInboundAt ?? null} />
        : <section className="inbox-thread empty"><small>Pick a conversation.</small></section>}
    </div>
  );
}

function Thread({ leadId, lead, messages, canSend, offline, lastInboundAt }: {
  leadId: string; lead?: Lead; messages: Message[]; canSend: boolean; offline: boolean; lastInboundAt: number | null;
}) {
  const [reply, setReply] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const list = useMemo(() => threadMessages(messages, leadId), [messages, leadId]);
  const bottom = useRef<HTMLDivElement>(null);
  useEffect(() => { bottom.current?.scrollIntoView({ block: 'end' }); }, [list.length]);
  const win = replyWindow(lastInboundAt, lead?.lastInboundAt);
  const digits = (lead?.phone ?? '').replace(/\D/g, '');

  if (!lead) return <section className="inbox-thread empty"><small>This conversation is not on this device.</small></section>;

  const send = async (e: FormEvent) => {
    e.preventDefault();
    const body = reply.trim();
    if (!body || !win.open) return;
    try {
      await engine!.create('messages', { leadId, body, templateName: null, templateVars: null });
      setReply(''); setErr(null);
    } catch (x) { setErr((x as Error).message); }
  };

  return (
    <section className="inbox-thread" aria-label={`Conversation with ${lead.name}`}>
      <header className="thread-head">
        <b>{lead.name}</b> <small>{lead.phone ?? 'no number'}</small>
        {digits && <a className="btn ghost" href={`https://wa.me/${digits}`} target="_blank" rel="noreferrer">Open in WhatsApp</a>}
      </header>
      <div className={`csw ${win.open ? 'open' : 'closed'}`} role="status">
        {win.open
          ? <>You can reply freely until <b>{time.format(win.closesAt)}</b>.</>
          : <>The 24-hour reply window {win.closedAt ? 'has closed' : 'has not opened yet'}. WhatsApp only allows approved templates until the customer writes again. Template sending is coming soon.</>}
      </div>
      <ol className="bubbles" aria-label="Messages, oldest first">
        {list.map((m) => {
          const tick = tickFor(m, offline);
          const ms = Date.parse(m.createdAt ?? '') || 0;
          return (
            <li key={m.id} className={`bubble ${m.direction}`}>
              <div>{m.body || '[template message]'}</div>
              <small>
                {ms ? short(ms) : ''}
                {tick && <span className={`tick ${tick.tone}`} title={tick.label} aria-label={tick.label}> {tick.icon}</span>}
              </small>
              {m.status === 'failed' && tick && <small className="err">{tick.label}</small>}
            </li>);
        })}
      </ol>
      <div ref={bottom} />
      {canSend && (
        <form className="composer row-inline" onSubmit={send}>
          <input value={reply} onChange={(e) => setReply(e.target.value)} aria-label="WhatsApp reply" disabled={!win.open}
            placeholder={win.open ? (offline ? 'Type a reply: it sends when you are back online' : 'Type a reply…') : 'Outside the 24 h window'} />
          <button className="btn primary" disabled={!win.open || !reply.trim()}>Send</button>
        </form>)}
      {err && <div className="err" role="alert">{err}</div>}
    </section>
  );
}
