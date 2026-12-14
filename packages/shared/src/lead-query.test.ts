import { describe, expect, it } from 'vitest';
import { formatHlc } from './hlc';
import {
  activeFilterCount, applyLeadQuery, EMPTY_LEAD_QUERY, leadQueryFromParams, leadQueryToParams, rowTimes, type LeadQuery,
} from './lead-query';

const at = (y: number, m: number, d: number) => new Date(y, m - 1, d, 12).getTime();
const lead = (id: string, f: Record<string, unknown>, created: number, updated = created) => ({
  id, _clocks: { name: formatHlc(created, 0, 'n'), stage: formatHlc(updated, 0, 'n') },
  name: id, stage: 'New', temp: 'Warm', tags: [], ownerId: 'me', valueMinor: 0, ...f,
});
const rows = [
  lead('Asha', { stage: 'Proposal', temp: 'Hot', source: 'WhatsApp', tags: ['vip', 'mumbai'], valueMinor: 500, company: 'Acme' }, at(2026, 12, 1), at(2026, 12, 10)),
  lead('Bilal', { stage: 'New', temp: 'Cold', source: 'Website', ownerId: 'u2', valueMinor: 900 }, at(2026, 12, 5)),
  lead('Chitra', { stage: 'Won', temp: 'Warm', source: 'WhatsApp', tags: ['vip'], valueMinor: 100, phone: '+919876500000' }, at(2026, 11, 20), at(2026, 12, 2)),
  lead('Gone', { deletedAt: '2026-12-01T00:00:00Z' }, at(2026, 12, 1)),
];
const run = (q: Partial<LeadQuery>, stages = ['New', 'Proposal', 'Won']) =>
  applyLeadQuery(rows, { ...EMPTY_LEAD_QUERY, ...q }, 'me', stages).map((r) => r.id);

describe('B5 · lead query', () => {
  it('drops tombstones and sorts by last change, newest first, by default', () => {
    expect(run({})).toEqual(['Asha', 'Bilal', 'Chitra']);
  });

  it('filters by stage, temperature, source, owner and every tag', () => {
    expect(run({ stages: ['New', 'Won'] })).toEqual(['Bilal', 'Chitra']);
    expect(run({ temps: ['Hot'] })).toEqual(['Asha']);
    expect(run({ sources: ['WhatsApp'] })).toEqual(['Asha', 'Chitra']);
    expect(run({ owner: 'me' })).toEqual(['Asha', 'Chitra']);
    expect(run({ owner: 'u2' })).toEqual(['Bilal']);
    expect(run({ tags: ['vip'] })).toEqual(['Asha', 'Chitra']);
    expect(run({ tags: ['vip', 'mumbai'] })).toEqual(['Asha']);
  });

  it('searches name, company, phone and tags', () => {
    expect(run({ q: 'acme' })).toEqual(['Asha']);
    expect(run({ q: '98765' })).toEqual(['Chitra']);
    expect(run({ q: 'MUMBAI' })).toEqual(['Asha']);
  });

  it('filters by created or updated date, both ends inclusive', () => {
    expect(run({ from: '2026-12-01', to: '2026-12-05' })).toEqual(['Asha', 'Bilal']);
    expect(run({ dateField: 'updated', from: '2026-12-02', to: '2026-12-02' })).toEqual(['Chitra']);
  });

  it('sorts by value, name, temperature and pipeline order of stage', () => {
    expect(run({ sort: 'value', dir: 'desc' })).toEqual(['Bilal', 'Asha', 'Chitra']);
    expect(run({ sort: 'name', dir: 'asc' })).toEqual(['Asha', 'Bilal', 'Chitra']);
    expect(run({ sort: 'temp', dir: 'asc' })).toEqual(['Asha', 'Chitra', 'Bilal']);
    expect(run({ sort: 'stage', dir: 'asc' })).toEqual(['Bilal', 'Asha', 'Chitra']);
  });

  it('reads created and updated from the field clocks', () => {
    expect(rowTimes(rows[0])).toEqual({ created: at(2026, 12, 1), updated: at(2026, 12, 10) });
    expect(rowTimes({ id: 'x', _clocks: {} })).toEqual({ created: 0, updated: 0 });
  });

  it('round-trips through a URL, keeping only what differs from the default', () => {
    const q: LeadQuery = { ...EMPTY_LEAD_QUERY, stages: ['New', 'Won'], tags: ['vip'], owner: 'me', from: '2026-12-01', sort: 'value', dir: 'asc' };
    const p = leadQueryToParams(q);
    expect(p.has('dir')).toBe(true);
    expect(p.has('dateField')).toBe(false);
    expect(leadQueryFromParams(new URLSearchParams(p.toString()))).toEqual(q);
    expect(leadQueryToParams(EMPTY_LEAD_QUERY).toString()).toBe('');
  });

  it('ignores malformed values instead of breaking the list', () => {
    const q = leadQueryFromParams(new URLSearchParams('sort=drop+table&dir=sideways&from=yesterday&stages=,,New,'));
    expect(q).toEqual({ ...EMPTY_LEAD_QUERY, stages: ['New'] });
  });

  it('counts the filters that are on', () => {
    expect(activeFilterCount({ ...EMPTY_LEAD_QUERY, stages: ['a', 'b'], owner: 'me', to: '2026-01-01', q: 'x' })).toBe(4);
  });

  it('handles 50,000 leads well inside a frame budget for filtering', () => {
    const many = Array.from({ length: 50_000 }, (_, i) =>
      lead(`L${i}`, { stage: i % 3 ? 'New' : 'Won', temp: i % 2 ? 'Hot' : 'Cold', valueMinor: i }, at(2026, 1, 1) + i * 60_000));
    const t0 = performance.now();
    const out = applyLeadQuery(many, { ...EMPTY_LEAD_QUERY, stages: ['Won'], temps: ['Hot'], q: 'l1', sort: 'value' }, 'me', ['New', 'Won']);
    const ms = performance.now() - t0;
    expect(out.length).toBeGreaterThan(0);
    expect(ms).toBeLessThan(500); // generous for CI; B28 records the real number
  });
});
