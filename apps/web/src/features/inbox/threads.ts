import type { Lead, Message } from '../../app/types';

/** WhatsApp's customer service window: free-form replies only within 24 h of the last inbound. */
export const CSW_MS = 24 * 3_600_000;

export interface LocalThread {
  lead: Lead;
  last: Message;
  lastAt: number;
  lastInboundAt: number | null;
  count: number;
}

const at = (m: Message) => Date.parse(m.createdAt ?? '') || 0;

/**
 * B14 · Threads from the rows already on this device. Sync only delivers messages the user may read,
 * so this list has the same scope as the server's inbox, and it works offline.
 */
export function buildThreads(messages: Message[], leads: Lead[]): LocalThread[] {
  const byLead = new Map(leads.map((l) => [l.id, l]));
  const out = new Map<string, LocalThread>();
  for (const m of messages) {
    const lead = m.leadId ? byLead.get(m.leadId) : undefined;
    if (!lead) continue;
    const t = out.get(lead.id);
    const ts = at(m);
    const inbound = m.direction === 'in' ? ts : null;
    if (!t) { out.set(lead.id, { lead, last: m, lastAt: ts, lastInboundAt: inbound, count: 1 }); continue; }
    t.count++;
    if (ts > t.lastAt || (ts === t.lastAt && m.id > t.last.id)) { t.last = m; t.lastAt = ts; }
    if (inbound !== null && (t.lastInboundAt === null || inbound > t.lastInboundAt)) t.lastInboundAt = inbound;
  }
  return [...out.values()].sort((a, b) => b.lastAt - a.lastAt || (a.lead.id < b.lead.id ? 1 : -1));
}

export const threadMessages = (messages: Message[], leadId: string) =>
  messages.filter((m) => m.leadId === leadId).sort((a, b) => at(a) - at(b) || (a.id < b.id ? -1 : 1));

export type WindowState = { open: true; closesAt: number } | { open: false; closedAt: number | null };

/** The lead's own lastInboundAt wins when it is newer than any inbound message held locally. */
export function replyWindow(lastInboundAt: number | null, leadLastInbound: string | null | undefined, now = Date.now()): WindowState {
  const fromLead = leadLastInbound ? Date.parse(leadLastInbound) : NaN;
  const last = Math.max(lastInboundAt ?? -Infinity, Number.isNaN(fromLead) ? -Infinity : fromLead);
  if (!Number.isFinite(last)) return { open: false, closedAt: null };
  return now - last < CSW_MS ? { open: true, closesAt: last + CSW_MS } : { open: false, closedAt: last + CSW_MS };
}

export interface Tick { icon: string; label: string; tone: 'muted' | 'ok' | 'read' | 'bad' }

/**
 * Delivery ticks for an outgoing message. `offline` marks a message the device has not been able to
 * hand to the server yet, which is different from one the server has queued for WhatsApp.
 */
export function tickFor(m: Pick<Message, 'status' | 'direction' | 'error'>, offline: boolean): Tick | null {
  if (m.direction !== 'out') return null;
  switch (m.status) {
    case 'sent': return { icon: '✓', label: 'Sent', tone: 'muted' };
    case 'delivered': return { icon: '✓✓', label: 'Delivered', tone: 'muted' };
    case 'read': return { icon: '✓✓', label: 'Read', tone: 'read' };
    case 'failed': return { icon: '!', label: m.error ? `Not sent: ${m.error.replace(/_/g, ' ')}` : 'Not sent', tone: 'bad' };
    default: return offline
      ? { icon: '⏱', label: 'Waiting for connection: sends when you are back online', tone: 'muted' }
      : { icon: '⏱', label: 'Sending', tone: 'muted' };
  }
}

/** Search across name, phone and the last message, case-insensitive. */
export const matchesQuery = (t: LocalThread, q: string) => {
  const s = q.trim().toLowerCase();
  return !s || `${t.lead.name} ${t.lead.phone ?? ''} ${t.last.body}`.toLowerCase().includes(s);
};
