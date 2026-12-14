import {
  Hlc, SYNC_PROTOCOL, applyPatchLww, mergeRows, uuidv7,
  type Mutation, type PullResponse, type PushRequest, type PushResponse, type SyncRow,
} from '@simplecrm/shared';

/** Implemented per platform: Dexie (web/desktop), SQLite (mobile), Memory (tests). */
export interface StorageAdapter {
  getRow(entity: string, id: string): Promise<SyncRow | undefined>;
  putRow(entity: string, row: SyncRow): Promise<void>;
  putRows(entity: string, rows: SyncRow[]): Promise<void>;
  applyPageChanges(
    upserts: { entity: string; row: SyncRow }[],
    deletions: { entity: string; id: string }[],
  ): Promise<void>;
  clearLocalData(): Promise<void>;
  deleteRow(entity: string, id: string): Promise<void>;
  listRows(entity: string): Promise<SyncRow[]>;
  outboxAdd(m: Mutation): Promise<void>;
  outboxAll(): Promise<Mutation[]>;
  outboxRemove(ids: string[]): Promise<void>;
  metaGet(key: string): Promise<string | undefined>;
  metaSet(key: string, value: string): Promise<void>;
  resetForResync(cursor: number, resyncId: string): Promise<void>;
}

export interface Transport {
  push(req: PushRequest): Promise<PushResponse>;
  pull(cursor: number, limit: number, deviceId: string, resyncAck?: string): Promise<PullResponse>;
}

export interface InitialSyncProgress {
  pages: number;
  records: number;
  hasMore: boolean;
}

export interface SyncEngineOptions {
  pullPageSize?: number;
}

/** `upgrade` is terminal: syncing stops until the app itself is updated. */
export type SyncStatus = 'idle' | 'syncing' | 'offline' | 'error' | 'upgrade' | 'wiped';
export interface SyncProgress {
  phase: 'initial' | 'incremental';
  state: 'started' | 'page' | 'complete' | 'interrupted' | 'wiped';
  cursor: number;
  pagesProcessed: number;
  rowsProcessed: number;
  hasMore: boolean;
  resumed: boolean;
}
export interface SyncEvents {
  onStatus?: (s: SyncStatus, pending: number) => void;
  onRejected?: (m: Mutation, reason: string) => void | Promise<void>;
  onProgress?: (progress: SyncProgress) => void;
  onWipe?: () => void | Promise<void>;
  onChange?: (entity: string) => void;
  onInitialSyncProgress?: (progress: InitialSyncProgress | null) => void;
  /** A19 · This build is too old for the server. Nothing will sync until it is updated. */
  onUpgradeRequired?: (message: string) => void;
  /**
   * B3 · Asked before every local write. Return a reason to refuse it (say, the offline session
   * has run out), or null to allow it. A refused write changes nothing and throws WriteBlocked.
   */
  canWrite?: () => string | null;
}

/** B3 · Thrown by mutate/create/remove when `canWrite` refuses. `message` is for the user. */
export class WriteBlocked extends Error {
  readonly code = 'WRITE_BLOCKED' as const;
}

export class SyncEngine {
  private hlc!: Hlc;
  private upgradeRequired = false;
  private wiping = false;
  private running: Promise<void> | null = null;
  private storageQueue: Promise<void> = Promise.resolve();
  private ready: Promise<void>;
  private readonly pullPageSize: number;

  constructor(
    private readonly storage: StorageAdapter,
    private readonly transport: Transport,
    private readonly deviceId: string,
    private readonly events: SyncEvents = {},
    options: SyncEngineOptions = {},
  ) {
    this.pullPageSize = options.pullPageSize ?? 500;
    if (!Number.isInteger(this.pullPageSize) || this.pullPageSize < 1 || this.pullPageSize > 1000) {
      throw new RangeError('pullPageSize must be an integer between 1 and 1000');
    }
    this.ready = this.init();
  }

  private async init() {
    this.hlc = new Hlc(this.deviceId, await this.storage.metaGet('hlc'));
  }

  private async withStorageLock<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.storageQueue;
    let release!: () => void;
    this.storageQueue = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await work();
    } finally {
      release();
    }
  }

  /** Apply locally first, queue for push. Works offline. Returns the new row. */
  async mutate(entity: string, rowId: string, patch: Record<string, unknown>): Promise<SyncRow> {
    const refused = this.events.canWrite?.();
    if (refused) throw new WriteBlocked(refused);
    await this.ready;
    const next = await this.withStorageLock(async () => {
      if (this.wiping) throw new Error('Local data is being securely wiped');
      const hlc = this.hlc.next();
      const current = (await this.storage.getRow(entity, rowId)) ?? { id: rowId, _clocks: {} };
      const baseClocks = Object.fromEntries(
        Object.keys(patch).map((field) => [field, current._clocks[field] ?? null]),
      );
      const updated = applyPatchLww(current, patch, hlc);
      await this.storage.putRow(entity, updated);
      await this.storage.outboxAdd({ id: uuidv7(), entity, rowId, op: 'upsert', patch, hlc, baseClocks });
      await this.storage.metaSet('hlc', this.hlc.last);
      return updated;
    });
    this.events.onChange?.(entity);
    void this.sync().catch(() => undefined);
    return next;
  }

  async retryRejected(mutation: Mutation, retryId = uuidv7()): Promise<string> {
    const refused = this.events.canWrite?.();
    if (refused) throw new WriteBlocked(refused);
    await this.ready;
    const patch = mutation.op === 'delete'
      ? { deletedAt: new Date().toISOString() }
      : (mutation.patch ?? {});
    await this.withStorageLock(async () => {
      if (this.wiping) throw new Error('Local data is being securely wiped');
      const hlc = this.hlc.next();
      const current = (await this.storage.getRow(mutation.entity, mutation.rowId))
        ?? { id: mutation.rowId, _clocks: {} };
      const next = applyPatchLww(current, patch, hlc);
      await this.storage.putRow(mutation.entity, next);
      await this.storage.outboxAdd({
        id: retryId,
        entity: mutation.entity,
        rowId: mutation.rowId,
        op: 'upsert',
        patch,
        hlc,
      });
      await this.storage.metaSet('hlc', this.hlc.last);
    });
    this.events.onChange?.(mutation.entity);
    void this.sync().catch(() => undefined);
    return retryId;
  }

  create(entity: string, patch: Record<string, unknown>): Promise<SyncRow> {
    return this.mutate(entity, uuidv7(), patch);
  }

  /** Soft delete (tombstone) so it propagates to other devices. */
  remove(entity: string, rowId: string) {
    return this.mutate(entity, rowId, { deletedAt: new Date().toISOString() });
  }

  /** Push outbox then pull until caught up. Safe to call concurrently. */
  sync(): Promise<void> {
    // A19: once the server has said this build is too old, stop trying. Local edits keep
    // working and stay in the outbox; they go up after the app is updated.
    if (this.upgradeRequired) return Promise.resolve();
    if (this.running) return this.running;
    this.running = this.runSync().finally(() => { this.running = null; });
    return this.running;
  }

  private async emit(status: SyncStatus) {
    this.events.onStatus?.(status, status === 'wiped' ? 0 : (await this.storage.outboxAll()).length);
  }

  private async runSync() {
    await this.ready;
    await this.emit('syncing');
    try {
      await this.push();
      const result = await this.pull();
      await this.emit(result === 'wiped' ? 'wiped' : 'idle');
    } catch (e) {
      const code = (e as { code?: string })?.code;
      if (code === 'UPGRADE') {
        // Do not retry: every later attempt would fail the same way, and the outbox is safer
        // on disk than merged by a server that reads this build's shapes differently.
        this.upgradeRequired = true;
        await this.emit('upgrade');
        this.events.onUpgradeRequired?.((e as Error).message);
        return;
      }
      const offline = e instanceof TypeError || code === 'OFFLINE';
      await this.emit(offline ? 'offline' : 'error');
      throw e;
    }
  }

  private async push() {
    for (;;) {
      const batch = (await this.storage.outboxAll()).slice(0, 100);
      if (!batch.length) return;
      const res = await this.transport.push({ protocol: SYNC_PROTOCOL, deviceId: this.deviceId, mutations: batch });
      const byId = new Map(batch.map((m) => [m.id, m]));
      for (const r of res.results) {
        if (r.status === 'rejected') {
          const mutation = byId.get(r.id);
          if (!mutation) throw new Error(`server rejected unknown mutation ${r.id}`);
          await this.events.onRejected?.(mutation, r.reason ?? 'rejected');
        }
      }
      // applied, duplicate and rejected are all final => drop from outbox
      await this.storage.outboxRemove(res.results.map((r) => r.id));
    }
  }

  private async pull(): Promise<'complete' | 'wiped'> {
    let cursor = Number((await this.storage.metaGet('cursor')) ?? 0);
    const marker = await this.storage.metaGet('initialSyncInProgress');
    const completionMarker = await this.storage.metaGet('initialSyncCompleted');
    const legacyCompletionMarker = await this.storage.metaGet('initialSyncComplete');
    const completed = completionMarker === 'true'
      || (completionMarker === undefined && legacyCompletionMarker === 'true');
    let initial = !completed;
    let resumed = initial && (marker === 'true'
      || (completionMarker === undefined && legacyCompletionMarker === 'false'));
    if (initial && !resumed) await this.storage.metaSet('initialSyncInProgress', 'true');
    let pagesProcessed = 0;
    let rowsProcessed = 0;
    let hasMore = true;
    let localDataWiped = false;
    const reportProgress = (state: SyncProgress['state'], progressCursor = cursor) => {
      const progress: SyncProgress = {
        phase: initial ? 'initial' : 'incremental',
        state,
        cursor: progressCursor,
        pagesProcessed,
        rowsProcessed,
        hasMore,
        resumed,
      };
      this.events.onProgress?.(progress);
      if (initial) {
        this.events.onInitialSyncProgress?.(
          state === 'complete' || state === 'wiped'
            ? null
            : { pages: pagesProcessed, records: rowsProcessed, hasMore },
        );
      }
    };

    try {
      if (initial) reportProgress('started');
      for (;;) {
        const resyncAck = (await this.storage.metaGet('resyncAck')) || undefined;
        let res: PullResponse;
        try {
          res = await this.transport.pull(cursor, this.pullPageSize, this.deviceId, resyncAck);
        } catch (error) {
          const resync = error as { code?: unknown; baseCursor?: unknown; resyncId?: unknown };
          if (resync.code !== 'RESYNC_REQUIRED') throw error;
          if (
            !Number.isSafeInteger(resync.baseCursor) ||
            (resync.baseCursor as number) < 0 ||
            typeof resync.resyncId !== 'string' ||
            !resync.resyncId
          ) throw error;

          cursor = resync.baseCursor as number;
          await this.withStorageLock(() => this.storage.resetForResync(cursor, resync.resyncId as string));
          initial = true;
          resumed = false;
          pagesProcessed = 0;
          rowsProcessed = 0;
          hasMore = true;
          reportProgress('started', cursor);
          continue;
        }
        if (res.wipe) {
          this.wiping = true;
          try {
            await this.withStorageLock(() => this.storage.clearLocalData());
            localDataWiped = true;
            hasMore = false;
            reportProgress('wiped', 0);
            await this.events.onWipe?.();
          } finally {
            this.wiping = false;
          }
          return 'wiped';
        }
        const touched = new Set<string>();
        await this.withStorageLock(async () => {
          const pending = await this.storage.outboxAll();
          const staged = new Map<string, { entity: string; id: string; row: SyncRow | undefined }>();
          for (const ch of res.changes) {
            touched.add(ch.entity);
            const key = JSON.stringify([ch.entity, ch.row.id]);
            const prior = staged.get(key);
            if (ch.deleted) {
              staged.set(key, { entity: ch.entity, id: ch.row.id, row: undefined });
              continue;
            }
            const local = prior ? prior.row : await this.storage.getRow(ch.entity, ch.row.id);
            let merged = local ? mergeRows(local, ch.row) : ch.row;
            // keep un-pushed local edits on top of what we just pulled
            for (const m of pending) {
              if (m.entity === ch.entity && m.rowId === ch.row.id && m.patch) merged = applyPatchLww(merged, m.patch, m.hlc);
            }
            staged.set(key, { entity: ch.entity, id: ch.row.id, row: merged });
          }

          const deletions: { entity: string; id: string }[] = [];
          const upserts: { entity: string; row: SyncRow }[] = [];
          for (const item of staged.values()) {
            if (item.row) {
              upserts.push({ entity: item.entity, row: item.row });
            } else {
              deletions.push({ entity: item.entity, id: item.id });
            }
          }

          await this.storage.applyPageChanges(upserts, deletions);
          cursor = res.nextCursor;
          hasMore = res.hasMore;
          await this.storage.metaSet('cursor', String(cursor));
          if (resyncAck) await this.storage.metaSet('resyncAck', '');
        });
        if (initial) {
          pagesProcessed += 1;
          rowsProcessed += res.changes.length;
          reportProgress('page');
        }
        touched.forEach((e) => this.events.onChange?.(e));
        if (!res.hasMore) {
          if (initial) {
            await this.storage.metaSet('initialSyncInProgress', 'false');
            await this.storage.metaSet('initialSyncCompleted', 'true');
            await this.storage.metaSet('initialSyncComplete', 'true');
            reportProgress('complete');
          }
          return 'complete';
        }
      }
    } catch (error) {
      if (initial && !localDataWiped) reportProgress('interrupted');
      throw error;
    }
  }
}
