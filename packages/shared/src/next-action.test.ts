import { describe, expect, it } from 'vitest';
import { ruleNextActions, SIGNAL_NAMES, type LeadSignals } from './next-action';

const base: LeadSignals = {
  stage: 'Proposal', closed: false, temp: 'Warm', valueMinor: 0, currency: 'INR', daysSinceContact: 1,
  unansweredInbound: false, hoursSinceInbound: null, daysInStage: 3, overdueTasks: 0, hasNextAction: true, ageDays: 20,
};
const run = (p: Partial<LeadSignals>) => ruleNextActions({ ...base, ...p });

describe('C21 · next best action (rules)', () => {
  it('suggests nothing for a closed lead or one that is on track', () => {
    expect(run({ closed: true, unansweredInbound: true })).toEqual([]);
    expect(run({})).toEqual([]);
  });

  it('puts an unanswered customer first, more urgently near the 24-hour window', () => {
    const [first] = run({ unansweredInbound: true, hoursSinceInbound: 21, overdueTasks: 2, daysSinceContact: 30 });
    expect(first).toMatchObject({ action: 'reply', signal: 'unanswered_inbound', priority: 100 });
    expect(first.why).toMatch(/21 hours/);
  });

  it('chases a quiet lead sooner when it is hot, and says how long it has been', () => {
    expect(run({ temp: 'Hot', daysSinceContact: 2 })[0]).toMatchObject({ action: 'call', signal: 'last_contact' });
    expect(run({ temp: 'Warm', daysSinceContact: 2 })).toEqual([]);
    expect(run({ temp: 'Warm', daysSinceContact: 6 })[0].why).toBe('No contact for 6 days.');
  });

  it('flags overdue tasks, a stalled stage and a missing next step, citing each', () => {
    const r = run({ overdueTasks: 1, daysInStage: 20, hasNextAction: false });
    expect(r.map((a) => a.signal)).toEqual(['overdue_tasks', 'stage_age', 'no_next_action']);
    expect(r[1].why).toBe('It has been in Proposal for 20 days.');
  });

  it('asks for first contact on a lead nobody has touched', () => {
    expect(run({ daysSinceContact: null, ageDays: 3 })[0]).toMatchObject({ action: 'call', title: 'Make first contact' });
    expect(run({ daysSinceContact: null, ageDays: 0 })[0]).toMatchObject({ action: 'qualify', signal: 'new_lead' });
  });

  it('gives at most three, one per kind, and only cites known signals', () => {
    const r = run({ unansweredInbound: true, hoursSinceInbound: 2, overdueTasks: 3, daysSinceContact: 40, daysInStage: 60, hasNextAction: false, temp: 'Hot' });
    expect(r).toHaveLength(3);
    expect(new Set(r.map((a) => a.action)).size).toBe(3);
    expect(r.every((a) => (SIGNAL_NAMES as readonly string[]).includes(a.signal))).toBe(true);
  });
});

describe('C25 · signals from the device’s own rows', () => {
  const now = Date.UTC(2026, 11, 14, 12);
  const h = (hoursAgo: number) => `${now - hoursAgo * 3_600_000}-0000-dev`;
  const iso = (hoursAgo: number) => new Date(now - hoursAgo * 3_600_000).toISOString();
  it('reads contact, the unanswered message, stage age and overdue tasks like the server', async () => {
    const { signalsFromRows } = await import('./next-action');
    const s = signalsFromRows(
      { id: 'L', _clocks: { name: h(24 * 30) }, stage: 'Proposal', temp: 'Hot', valueMinor: 500, currency: 'INR', nextAction: '' },
      {
        notes: [{ id: 'n', _clocks: { body: h(24 * 4) }, kind: 'call' }, { id: 'p', _clocks: { body: h(1) }, kind: 'note' }],
        messages: [{ id: 'm', _clocks: {}, direction: 'in', createdAt: iso(5) }],
        tasks: [{ id: 't', _clocks: {}, status: 'open', dueAt: iso(2) }, { id: 'u', _clocks: {}, status: 'done', dueAt: iso(2) }],
        stageHistory: [{ id: 's', _clocks: {}, at: iso(24 * 16) }],
      },
      { wonStage: 'Won', lostStage: 'Lost' }, now);
    expect(s).toMatchObject({ daysSinceContact: 0, unansweredInbound: true, overdueTasks: 1, daysInStage: 16, ageDays: 30, hasNextAction: false, closed: false });
    expect(Math.round(s.hoursSinceInbound!)).toBe(5);
    expect(ruleNextActions(s)[0].signal).toBe('unanswered_inbound');
  });
});
