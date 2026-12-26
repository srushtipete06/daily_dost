import { describe, expect, it } from 'vitest';
import { conflictCopy, emptyListCopy, rejectionCopy, syncErrorCopy } from './state-copy';

describe('B29 · sync error copy', () => {
  it('offline with pending changes tells the person what is saved and what to do', () => {
    const c = syncErrorCopy('offline', 3);
    expect(c.title).toBe('You are offline');
    expect(c.description).toContain('Your 3 changes are saved on this device and will sync when you reconnect.');
  });

  it('offline with one pending change uses singular wording', () => {
    const c = syncErrorCopy('offline', 1);
    expect(c.description).toContain('Your 1 change is saved on this device and will sync when you reconnect.');
  });

  it('offline with no pending changes does not promise sync', () => {
    const c = syncErrorCopy('offline', 0);
    expect(c.title).toBe('You are offline');
    expect(c.description).toContain('Nothing is waiting to sync right now.');
  });

  it('sync error with pending changes offers a retry next step', () => {
    const c = syncErrorCopy('error', 2);
    expect(c.title).toBe('Sync problem');
    expect(c.description).toContain('The last sync did not finish.');
    expect(c.description).toContain('try syncing again.');
  });

  it('sync error with no pending changes does not lose data', () => {
    const c = syncErrorCopy('error', 0);
    expect(c.description).toContain('nothing is lost.');
  });
});

describe('B29 · empty list copy', () => {
  it('empty with no filters tells them the list is empty', () => {
    const c = emptyListCopy('lead', false);
    expect(c.title).toBe('No leads yet');
    expect(c.description).toBe('Your leads list is empty.');
  });

  it('empty with filters tells them to change or clear filters', () => {
    const c = emptyListCopy('task', true);
    expect(c.title).toBe('No tasks match these filters');
    expect(c.description).toContain('Change the filters or clear them to see your tasks.');
  });
});

describe('B29 · conflict copy', () => {
  it('with conflicts tells them another device changed the same record', () => {
    const c = conflictCopy(true);
    expect(c.title).toBe('Conflicts to review');
    expect(c.description).toContain('Pick which version to keep for each conflict below.');
  });

  it('without conflicts says nothing to review', () => {
    const c = conflictCopy(false);
    expect(c.title).toBe('No conflicts');
    expect(c.description).toContain('all your records are in sync.');
  });
});

describe('B29 · rejection copy', () => {
  it('active rejections name the count and the next step', () => {
    const c = rejectionCopy(2, 1);
    expect(c.title).toBe('2 changes need attention');
    expect(c.description).toContain('The server refused 2 changes.');
    expect(c.description).toContain('Retry each one or dismiss it.');
    expect(c.description).toContain('1 change is in the history below.');
  });

  it('one active rejection uses singular wording', () => {
    const c = rejectionCopy(1, 0);
    expect(c.title).toBe('1 change needs attention');
    expect(c.description).toContain('The server refused 1 change.');
  });

  it('no active rejections but history exists says all handled', () => {
    const c = rejectionCopy(0, 3);
    expect(c.title).toBe('No rejected changes');
    expect(c.description).toContain('All handled.');
    expect(c.description).toContain('3 changes are in the history below.');
  });

  it('nothing at all is short and clear', () => {
    const c = rejectionCopy(0, 0);
    expect(c.title).toBe('No rejected changes');
    expect(c.description).toBe('Everything you changed was accepted by the server.');
  });
});
