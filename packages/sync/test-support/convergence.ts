import * as fc from 'fast-check';
import {
  applyPatchLww,
  compareHlc,
  type EntityName,
  type Mutation,
  type PullResponse,
  type PushRequest,
  type PushResponse,
  type SyncRow,
} from '@simplecrm/shared';
import { SyncEngine, type StorageAdapter, type Transport } from '../src/engine';

const DEVICE_COUNT = 3;
const DEVICE_IDS = [0, 1, 2] as const;
const WRITABLE_ENTITIES = ['leads', 'tasks', 'notes', 'messages'] as const satisfies readonly EntityName[];
const PRIMARY_FIELD: Record<WritableEntity, string> = {
  leads: 'name',
  tasks: 'title',
  notes: 'body',
  messages: 'body',
};
const INITIAL_CLOCK = 1_700_000_000_000;

type WritableEntity = Exclude<EntityName, 'leadStageHistory'>;

export interface MutationScenario {
  device: number;
  entity: WritableEntity;
  row: number;
  field: string;
  value: string | null;
}

export type ScenarioStep =
  | { kind: 'online'; device: number; online: boolean }
  | { kind: 'sync'; device: number }
  | { kind: 'mutate'; mutation: MutationScenario };

export interface ConvergenceScenario {
  concurrent: readonly [MutationScenario, MutationScenario, MutationScenario];
  steps: ScenarioStep[];
  drainOrder: number[];
}

export interface AdapterInstance {
  adapter: StorageAdapter;
  cleanup?: () => Promise<void>;
}

export type AdapterFactory = (device: number) => AdapterInstance | Promise<AdapterInstance>;

const textArb = fc.string({ minLength: 1, maxLength: 20 });
const deviceArb = fc.integer({ min: 0, max: DEVICE_COUNT - 1 });
const entityArb = fc.constantFrom(...WRITABLE_ENTITIES);
const rowArb = fc.integer({ min: 0, max: 3 });
const timestampArb = fc.integer({ min: 0, max: 31 }).map((day) => `2025-01-${String(day + 1).padStart(2, '0')}T00:00:00.000Z`);

function mutationArb(entity: WritableEntity, field: string): fc.Arbitrary<MutationScenario> {
  return fc.record({
    device: deviceArb,
    row: rowArb,
    value: textArb,
  }).map(({ device, row, value }) => ({ device, entity, row, field, value }));
}

function deletedAtMutationArb(entity: 'leads' | 'tasks' | 'notes'): fc.Arbitrary<MutationScenario> {
  return fc.record({
    device: deviceArb,
    row: rowArb,
    value: fc.option(timestampArb, { nil: null }),
  }).map(({ device, row, value }) => ({ device, entity, row, field: 'deletedAt', value }));
}

const anyMutationArb = fc.oneof(
  mutationArb('leads', 'name'),
  mutationArb('tasks', 'title'),
  mutationArb('notes', 'body'),
  mutationArb('messages', 'body'),
  deletedAtMutationArb('leads'),
  deletedAtMutationArb('tasks'),
  deletedAtMutationArb('notes'),
);

const scenarioStepArb: fc.Arbitrary<ScenarioStep> = fc.oneof(
  fc.record({ kind: fc.constant<'online'>('online'), device: deviceArb, online: fc.boolean() }),
  fc.record({ kind: fc.constant<'sync'>('sync'), device: deviceArb }),
  anyMutationArb.map((mutation) => ({ kind: 'mutate' as const, mutation })),
);

const concurrentArb: fc.Arbitrary<ConvergenceScenario['concurrent']> = fc.record({
  entity: entityArb,
  row: rowArb,
  values: fc.tuple(textArb, textArb, textArb),
}).map(({ entity, row, values }) => values.map((value, device) => ({
  device,
  entity,
  row,
  field: PRIMARY_FIELD[entity],
  value,
})) as [MutationScenario, MutationScenario, MutationScenario]);

export const convergenceScenarioArbitrary: fc.Arbitrary<ConvergenceScenario> = fc.record({
  concurrent: concurrentArb,
  steps: fc.array(scenarioStepArb, { minLength: 4, maxLength: 14 }),
  drainOrder: fc.uniqueArray(deviceArb, { minLength: DEVICE_COUNT, maxLength: DEVICE_COUNT }),
});

interface LoggedChange {
  cursor: number;
  entity: string;
  row: SyncRow;
}

class PropertyTransport {
  private readonly onlineDevices = new Set<string>();
  private readonly rows = new Map<string, { entity: string; row: SyncRow }>();
  private readonly changes: LoggedChange[] = [];
  private readonly seenMutationIds = new Set<string>();
  readonly acknowledged: Mutation[] = [];

  setOnline(deviceId: string, online: boolean) {
    if (online) this.onlineDevices.add(deviceId);
    else this.onlineDevices.delete(deviceId);
  }

  forDevice(deviceId: string): Transport {
    return {
      push: (request) => this.push(request),
      pull: (cursor, limit) => this.pull(cursor, limit, deviceId),
    };
  }

  async push(request: PushRequest): Promise<PushResponse> {
    this.assertOnline(request.deviceId);
    const results = request.mutations.map((mutation) => {
      if (this.seenMutationIds.has(mutation.id)) {
        return { id: mutation.id, status: 'duplicate' as const };
      }

      this.seenMutationIds.add(mutation.id);
      this.acknowledged.push(mutation);
      const key = rowKey(mutation.entity, mutation.rowId);
      const current = this.rows.get(key)?.row ?? { id: mutation.rowId, _clocks: {} };
      const merged = applyPatchLww(current, mutation.patch ?? {}, mutation.hlc);
      this.rows.set(key, { entity: mutation.entity, row: merged });
      this.changes.push({ cursor: this.changes.length + 1, entity: mutation.entity, row: merged });
      return { id: mutation.id, status: 'applied' as const };
    });

    return { results, serverTime: new Date().toISOString() };
  }

  async pull(cursor: number, limit: number, deviceId: string): Promise<PullResponse> {
    this.assertOnline(deviceId);
    const page = this.changes.filter((change) => change.cursor > cursor).slice(0, limit);
    return {
      changes: page.map(({ entity, row }) => ({ entity, row, deleted: false })),
      nextCursor: page.at(-1)?.cursor ?? cursor,
      hasMore: page.length > 0 && page.at(-1)!.cursor < this.changes.length,
    };
  }

  serverRows(): { entity: string; row: SyncRow }[] {
    return [...this.rows.values()];
  }

  get changeCount() {
    return this.changes.length;
  }

  private assertOnline(deviceId: string) {
    if (!this.onlineDevices.has(deviceId)) {
      throw Object.assign(new TypeError(`Device ${deviceId} is offline`), { code: 'OFFLINE' });
    }
  }
}

export interface PropertyRunOptions {
  adapterName: string;
  createAdapter: AdapterFactory;
  seed: number;
  numRuns: number;
}

export async function runConvergenceProperty({
  adapterName,
  createAdapter,
  seed,
  numRuns,
}: PropertyRunOptions): Promise<void> {
  let logicalTime = INITIAL_CLOCK;
  const realDateNow = Date.now;
  Date.now = () => logicalTime;

  try {
    await fc.assert(
      fc.asyncProperty(convergenceScenarioArbitrary, async (scenario) => {
        const devices: AdapterInstance[] = [];
        try {
          for (const device of DEVICE_IDS) {
            devices.push(await createAdapter(device));
          }

          for (const { adapter } of devices) {
            for (const entity of WRITABLE_ENTITIES) {
              if ((await adapter.listRows(entity)).length !== 0) {
                throw new Error(`${adapterName}: scenario started with stale ${entity} rows`);
              }
            }
            if ((await adapter.outboxAll()).length !== 0) {
              throw new Error(`${adapterName}: scenario started with stale outbox mutations`);
            }
            for (const key of ['cursor', 'hlc', 'initialSyncCompleted']) {
              if (await adapter.metaGet(key) !== undefined) {
                throw new Error(`${adapterName}: scenario started with stale ${key} metadata`);
              }
            }
          }

          const transport = new PropertyTransport();
          const engines = devices.map(({ adapter }, device) =>
            new SyncEngine(
              adapter,
              transport.forDevice(deviceId(device)),
              deviceId(device),
            ),
          );
          let expectedMutations = 0;

          const executeMutation = async (mutation: MutationScenario) => {
            logicalTime += 1;
            await engines[mutation.device].mutate(
              mutation.entity,
              rowId(mutation.row),
              { [mutation.field]: mutation.value },
            );
            expectedMutations += 1;
            await syncAllowingOffline(engines[mutation.device]);
          };

          for (const device of DEVICE_IDS) transport.setOnline(deviceId(device), false);

          // All three edits share one HLC wall-clock value and row/field, producing true concurrency.
          const concurrentWrites = await Promise.all(scenario.concurrent.map(async (mutation) => {
            await engines[mutation.device].mutate(
              mutation.entity,
              rowId(mutation.row),
              { [mutation.field]: mutation.value },
            );
            expectedMutations += 1;
            return engines[mutation.device];
          }));
          await Promise.all(concurrentWrites.map(syncAllowingOffline));

          for (const step of scenario.steps) {
            logicalTime += 1;
            if (step.kind === 'online') {
              const id = deviceId(step.device);
              transport.setOnline(id, step.online);
              if (step.online) await syncAllowingOffline(engines[step.device]);
            } else if (step.kind === 'sync') {
              await syncAllowingOffline(engines[step.device]);
            } else {
              await executeMutation(step.mutation);
            }
          }

          for (const device of DEVICE_IDS) transport.setOnline(deviceId(device), true);
          for (let round = 0; round < 3; round += 1) {
            for (const device of scenario.drainOrder) {
              await engines[device].sync();
            }
          }

          if (transport.acknowledged.length !== expectedMutations) {
            throw new Error(
              `${adapterName}: expected ${expectedMutations} acknowledged mutations, received ${transport.acknowledged.length}`,
            );
          }
          assertAcknowledgedMutations(transport.acknowledged, transport.serverRows(), adapterName);

          const canonicalStates = await Promise.all(devices.map(({ adapter }) => canonicalAdapterState(adapter)));
          const serverState = canonicalRows(transport.serverRows());
          if (canonicalStates.some((state) => state !== canonicalStates[0]) || canonicalStates[0] !== serverState) {
            throw new Error(`${adapterName}: device or server canonical states did not converge`);
          }
          for (const { adapter } of devices) {
            if ((await adapter.outboxAll()).length !== 0) {
              throw new Error(`${adapterName}: an outbox mutation remained after final synchronization`);
            }
          }

          const stableState = canonicalStates[0];
          const stableChangeCount = transport.changeCount;
          for (const device of scenario.drainOrder) await engines[device].sync();
          const repeatedStates = await Promise.all(devices.map(({ adapter }) => canonicalAdapterState(adapter)));
          if (
            repeatedStates.some((state) => state !== stableState) ||
            transport.changeCount !== stableChangeCount
          ) {
            throw new Error(`${adapterName}: repeated synchronization changed converged state`);
          }
        } finally {
          await Promise.all(devices.map(({ cleanup }) => cleanup?.()));
        }
      }),
      { seed, numRuns },
    );
  } catch (error) {
    throw new Error(
      `[A23 ${adapterName}] property failed; reproduce with seed ${seed} and ${numRuns} runs.\n${String(error)}`,
      { cause: error },
    );
  } finally {
    Date.now = realDateNow;
  }
}

async function syncAllowingOffline(engine: SyncEngine): Promise<void> {
  try {
    await engine.sync();
  } catch (error) {
    if (!(error instanceof TypeError) && (error as { code?: string })?.code !== 'OFFLINE') {
      throw error;
    }
  }
}

function assertAcknowledgedMutations(
  mutations: Mutation[],
  serverRows: { entity: string; row: SyncRow }[],
  adapterName: string,
) {
  const rows = new Map(serverRows.map(({ entity, row }) => [rowKey(entity, row.id), row]));
  const winners = new Map<string, { mutation: Mutation; field: string; value: unknown }>();
  for (const mutation of mutations) {
    for (const [field, value] of Object.entries(mutation.patch ?? {})) {
      const key = JSON.stringify([mutation.entity, mutation.rowId, field]);
      const prior = winners.get(key);
      if (!prior || compareHlc(mutation.hlc, prior.mutation.hlc) > 0) {
        winners.set(key, { mutation, field, value });
      }
    }
  }

  for (const { mutation, field, value } of winners.values()) {
    const row = rows.get(rowKey(mutation.entity, mutation.rowId));
    if (!row) throw new Error(`${adapterName}: acknowledged mutation ${mutation.id} has no server row`);
    if (row._clocks[field] !== mutation.hlc || row[field] !== value) {
      throw new Error(`${adapterName}: final server value does not match the HLC/LWW winner`);
    }
  }
}

async function canonicalAdapterState(adapter: StorageAdapter): Promise<string> {
  const rows = await Promise.all(WRITABLE_ENTITIES.map(async (entity) => ({
    entity,
    rows: await adapter.listRows(entity),
  })));
  return canonicalRows(rows.flatMap(({ entity, rows: entityRows }) =>
    entityRows.map((row) => ({ entity, row })),
  ));
}

function canonicalRows(rows: { entity: string; row: SyncRow }[]): string {
  return JSON.stringify(
    rows
      .slice()
      .sort((a, b) => rowKey(a.entity, a.row.id).localeCompare(rowKey(b.entity, b.row.id)))
      .map(({ entity, row }) => ({ entity, row: sortObject(row) }))
  );
}

function sortObject(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortObject);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, sortObject(item)]),
    );
  }
  return value;
}

function rowKey(entity: string, id: string): string {
  return JSON.stringify([entity, id]);
}

function rowId(index: number): string {
  return `a23-row-${index}`;
}

function deviceId(index: number): string {
  return `a23-device-${index}`;
}
