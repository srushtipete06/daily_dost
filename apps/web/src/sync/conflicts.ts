import { api } from '../app/session';

export interface ConflictRecord {
  id: string;
  entity: string;
  rowId: string;
  field: string;
  losingValue: unknown;
  losingActorId: string | null;
  losingHlc: string;
  timestamp: string;
}

export interface ConflictPage {
  items: ConflictRecord[];
  nextCursor: string | null;
  hasMore: boolean;
}

export async function fetchConflicts(cursor?: string): Promise<ConflictPage> {
  const query = new URLSearchParams({ limit: '50' });
  if (cursor) query.set('cursor', cursor);
  return api<ConflictPage>(`/v1/sync/conflicts?${query}`);
}

export function formatConflictValue(value: unknown): string {
  if (typeof value === 'string') return value;
  const serialized = JSON.stringify(value, null, 2);
  return serialized ?? String(value);
}
