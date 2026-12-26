import { describe, expect, it } from 'vitest';
import type { Lead, Message } from '../../app/types';
import { buildThreads, CSW_MS, matchesQuery, replyWindow, threadMessages, tickFor } from './threads';

const lead = (id: string, name: string, extra: Partial<Lead> = {}) => ({ id, name, stage: 'New', temp: 'Warm', valueMinor: 0, currency: 'INR', ownerId: 'u1', ...extra }) as Lead;
const msg = (id: string, leadId: string, direction: 'in' | 'out', at: string, extra: Partial<Message> = {}) =>
  ({ id, leadId, direction, body: `${direction} ${id}`, status: direction === 'in' ? 'received' : 'sent', createdAt: at, ...extra }) as Message;

describe('B14 · inbox threads', () => {
  const leads = [lead('a', 'Asha', { phone: '+919800000001' }), lead('b', 'Bala')];
  const messages = [
    msg('1', 'a', 'in', '2026-12-18T09:00:00Z'), msg('2', 'a', 'out', '2026-12-18T09:05:00Z'),
    msg('3', 'b', 'in', '2026-12-18T10:00:00Z'), msg('4', 'gone', 'in', '2026-12-18T11:00:00Z'),
  ];

  it('makes one thread per visible lead, newest first, skipping messages whose lead is not on the device', () => {
    const t = buildThreads(messages, leads);
    expect(t.map((x) => x.lead.id)).toEqual(['b', 'a']);
    expect(t[1]).toMatchObject({ count: 2, last: { id: '2' }, lastInboundAt: Date.parse('2026-12-18T09:00:00Z') });
  });

  it('lists one thread oldest first', () => {
    expect(threadMessages([...messages].reverse(), 'a').map((m) => m.id)).toEqual(['1', '2']);
  });

  it('searches name, number and last message', () => {
    const [b, a] = buildThreads(messages, leads);
    expect(matchesQuery(a, '9800000001')).toBe(true);
    expect(matchesQuery(a, 'asha')).toBe(true);
    expect(matchesQuery(b, 'asha')).toBe(false);
    expect(matchesQuery(b, '')).toBe(true);
  });

  it('opens the reply window for 24 h after the last inbound message', () => {
    const t = Date.parse('2026-12-18T09:00:00Z');
    expect(replyWindow(t, null, t + CSW_MS - 1)).toEqual({ open: true, closesAt: t + CSW_MS });
    expect(replyWindow(t, null, t + CSW_MS)).toEqual({ open: false, closedAt: t + CSW_MS });
    expect(replyWindow(null, null, t)).toEqual({ open: false, closedAt: null });
    // The lead's own lastInboundAt counts when the message itself has not synced yet.
    expect(replyWindow(null, '2026-12-18T09:00:00Z', t + 1000).open).toBe(true);
  });

  it('shows delivery ticks for outgoing messages only', () => {
    expect(tickFor({ direction: 'in', status: 'received' }, false)).toBeNull();
    expect(tickFor({ direction: 'out', status: 'sent' }, false)?.icon).toBe('✓');
    expect(tickFor({ direction: 'out', status: 'delivered' }, false)?.icon).toBe('✓✓');
    expect(tickFor({ direction: 'out', status: 'read' }, false)?.tone).toBe('read');
    expect(tickFor({ direction: 'out', status: 'failed', error: 'whatsapp_not_connected' }, false)?.label).toBe('Not sent: whatsapp not connected');
  });

  it('says a queued message is waiting for a connection when offline', () => {
    expect(tickFor({ direction: 'out', status: 'queued' }, true)?.label).toMatch(/back online/);
    expect(tickFor({ direction: 'out', status: 'queued' }, false)?.label).toBe('Sending');
  });
});
