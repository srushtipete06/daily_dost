import type { SyncRow } from './lww';

/**
 * A19 · The protocol this build speaks, and the oldest it still accepts.
 *
 * Bump SYNC_PROTOCOL for any change to the wire shape. Raise MIN_SYNC_PROTOCOL only when an
 * older client can no longer be merged safely — every client below it is told to upgrade with
 * a 426 and stops syncing, which is the point: a silent merge against a shape the client does
 * not understand corrupts data on a device nobody can reach.
 */
export const SYNC_PROTOCOL = 1;
export const MIN_SYNC_PROTOCOL = 1;

export interface UpgradeRequiredBody {
  error: 'upgrade_required';
  /** what the client sent, what the server speaks, what it still accepts */
  yours: number;
  current: number;
  minimum: number;
  message: string;
}

export interface Mutation {
  /** unique per mutation => idempotent push */
  id: string;
  entity: string;
  rowId: string;
  op: 'upsert' | 'delete';
  patch?: Record<string, unknown>;
  hlc: string;
  /** Field clocks observed by the client when it created this mutation. */
  baseClocks?: Record<string, string | null>;
}

export interface PushRequest {
  protocol: number;
  deviceId: string;
  mutations: Mutation[];
}

export type MutationStatus = 'applied' | 'duplicate' | 'rejected';
export interface MutationResult {
  id: string;
  status: MutationStatus;
  /** A10: `offline_expired` = made while the device's offline window had lapsed (FR-AUTH-03). */
  reason?: 'forbidden' | 'invalid' | 'clock' | 'unknown_entity' | 'scope' | 'offline_expired';
}
export interface PushResponse {
  results: MutationResult[];
  serverTime: string;
}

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

export interface PulledChange {
  entity: string;
  row: SyncRow;
  /** true = remove from local store (tombstone or lost visibility) */
  deleted: boolean;
  reason?: 'tombstone' | 'scope';
}
export interface PullResponse {
  changes: PulledChange[];
  nextCursor: number;
  hasMore: boolean;
  /** A9 · This device must destroy its local copy: the account was deactivated or wiped. */
  wipe?: boolean;
  /** A19 · What the server speaks, so a client can warn before it is cut off. */
  protocol?: number;
  serverTime?: string;
}

export interface ResyncRequiredBody {
  error: 'resync_required';
  baseCursor: number;
  resyncId: string;
}

/** A30 · Keyset page over the records REST API. */
export interface Page<T> {
  items: T[];
  /** pass back as `cursor`; null when this is the last page */
  nextCursor: string | null;
  hasMore: boolean;
}
