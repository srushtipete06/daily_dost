import { describe, expect, it } from 'vitest';
import { missingLostReason } from './won-lost';

const lost = (before: { stage?: string; lostReason?: string | null } | undefined, patch: Record<string, unknown>) =>
  missingLostReason('Lost', before, patch);

describe('B9 · lost needs a reason', () => {
  it('refuses moving into Lost without a reason, or with a blank one', () => {
    expect(lost({ stage: 'Proposal' }, { stage: 'Lost' })).toBe(true);
    expect(lost({ stage: 'Proposal' }, { stage: 'Lost', lostReason: '   ' })).toBe(true);
    expect(lost(undefined, { stage: 'Lost' })).toBe(true); // created straight into Lost
  });
  it('accepts it with a reason', () => {
    expect(lost({ stage: 'Proposal' }, { stage: 'Lost', lostReason: 'Price too high' })).toBe(false);
    expect(lost({ stage: 'Proposal', lostReason: 'Earlier reason' }, { stage: 'Lost' })).toBe(false);
  });
  it('refuses clearing the reason of a lost lead', () => {
    expect(lost({ stage: 'Lost', lostReason: 'No budget' }, { lostReason: '' })).toBe(true);
    expect(lost({ stage: 'Lost', lostReason: 'No budget' }, { lostReason: null })).toBe(true);
  });
  it('leaves other changes alone, including to leads lost before this rule', () => {
    expect(lost({ stage: 'Lost', lostReason: null }, { temp: 'Cold' })).toBe(false);
    expect(lost({ stage: 'Proposal' }, { stage: 'Won' })).toBe(false);
    expect(lost({ stage: 'Lost', lostReason: null }, { stage: 'Proposal' })).toBe(false);
  });
});
