/**
 * B29 · Plain-language copy for sync error, empty and conflict states.
 * Every string is user-facing: no error codes, no technical jargon, always a
 * next step the person can take.
 */

export interface StateCopy {
  title: string;
  description: string;
}

const plural = (word: string) => (word.endsWith('s') ? word : `${word}s`);

/** Offline / sync errors */
export function syncErrorCopy(status: 'error' | 'offline', pending: number): StateCopy {
  if (status === 'offline') {
    return {
      title: 'You are offline',
      description: pending > 0
        ? `Your ${pending} change${pending === 1 ? '' : 's'} ${pending === 1 ? 'is' : 'are'} saved on this device and will sync when you reconnect.`
        : 'Nothing is waiting to sync right now. Your data is saved on this device.',
    };
  }
  return {
    title: 'Sync problem',
    description: pending > 0
      ? `The last sync did not finish. Your ${pending} pending change${pending === 1 ? '' : 's'} ${pending === 1 ? 'is' : 'are'} still saved — try syncing again.`
      : 'The last sync did not finish. Try syncing again — nothing is lost.',
  };
}

/** Empty states for feature lists */
export function emptyListCopy(entity: string, hasFilters: boolean): StateCopy {
  const many = plural(entity);
  if (hasFilters) {
    return {
      title: `No ${many} match these filters`,
      description: `Change the filters or clear them to see your ${many}.`,
    };
  }
  return {
    title: `No ${many} yet`,
    description: `Your ${many} list is empty.`,
  };
}

/** Conflict states */
export function conflictCopy(hasConflicts: boolean): StateCopy {
  if (hasConflicts) {
    return {
      title: 'Conflicts to review',
      description: 'Another device changed the same record while you were offline. Pick which version to keep for each conflict below.',
    };
  }
  return {
    title: 'No conflicts',
    description: 'Nothing to review — all your records are in sync.',
  };
}

/** Rejection (rejected change) states */
export function rejectionCopy(active: number, history: number): StateCopy {
  return {
    title: active > 0 ? `${active} ${active === 1 ? 'change' : 'changes'} ${active === 1 ? 'needs' : 'need'} attention` : 'No rejected changes',
    description: active > 0
      ? `The server refused ${active} ${active === 1 ? 'change' : 'changes'}. Retry each one or dismiss it. ${history > 0 ? `${history} ${history === 1 ? 'change' : 'changes'} ${history === 1 ? 'is' : 'are'} in the history below.` : ''}`
      : history > 0
        ? `All handled. ${history} ${history === 1 ? 'change' : 'changes'} ${history === 1 ? 'is' : 'are'} in the history below.`
        : 'Everything you changed was accepted by the server.',
  };
}
