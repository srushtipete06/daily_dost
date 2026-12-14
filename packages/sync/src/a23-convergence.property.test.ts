import { describe, it } from 'vitest';
import { MemoryAdapter } from './memory-adapter';
import { runConvergenceProperty } from '../test-support/convergence';

describe('A23 three-device convergence property', () => {
  it('converges 1,000 randomized scenarios with MemoryAdapter', async () => {
    await runConvergenceProperty({
      adapterName: 'MemoryAdapter',
      createAdapter: () => ({ adapter: new MemoryAdapter() }),
      seed: 23023,
      numRuns: 1000,
    });
  }, 120_000);
});
