import { beforeEach, describe, expect, it, vi } from 'vitest';

const { api } = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock('../app/session', () => ({ api }));

import { fetchConflicts, formatConflictValue } from './conflicts';
import { syncStatusLabel } from './SyncCenter';

describe('sync UX helpers', () => {
  beforeEach(() => api.mockReset());

  it('displays the upgrade state as an action-required status', () => {
    expect(syncStatusLabel('upgrade')).toBe('Update required');
    expect(syncStatusLabel('idle')).toBe('Up to date');
  });

  it('requests conflict pages with the expected cursor and returns the server page', async () => {
    const page = { items: [], nextCursor: 'next-page', hasMore: true };
    api.mockResolvedValue(page);

    await expect(fetchConflicts('current-page')).resolves.toEqual(page);
    expect(api).toHaveBeenCalledWith('/v1/sync/conflicts?limit=50&cursor=current-page');

    api.mockResolvedValue({ items: [], nextCursor: null, hasMore: false });
    await fetchConflicts();
    expect(api).toHaveBeenLastCalledWith('/v1/sync/conflicts?limit=50');
  });

  it('formats structured conflict values without losing their content', () => {
    expect(formatConflictValue({ stage: 'Proposal' })).toBe('{\n  "stage": "Proposal"\n}');
    expect(formatConflictValue('old value')).toBe('old value');
  });
});
