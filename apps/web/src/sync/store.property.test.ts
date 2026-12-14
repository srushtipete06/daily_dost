import 'fake-indexeddb/auto';
import { afterEach, describe, it } from 'vitest';
import { CrmDb, DexieAdapter } from './store';
import { runConvergenceProperty } from '../../../../packages/sync/test-support/convergence';

const databases = new Set<CrmDb>();
let databaseId = 0;

function createAdapter(device: number) {
  const db = new CrmDb(`simplecrm-a23-${Date.now()}-${++databaseId}-device-${device}`);
  databases.add(db);
  return {
    adapter: new DexieAdapter(db),
    cleanup: async () => {
      await db.delete();
      databases.delete(db);
    },
  };
}

afterEach(async () => {
  await Promise.all([...databases].map(async (db) => {
    await db.delete();
    databases.delete(db);
  }));
});

describe('A23 three-device convergence property', () => {
  it('converges the same 1,000 randomized scenarios with isolated Dexie databases', async () => {
    await runConvergenceProperty({
      adapterName: 'DexieAdapter',
      createAdapter,
      seed: 23023,
      numRuns: 1000,
    });
  }, 120_000);
});
