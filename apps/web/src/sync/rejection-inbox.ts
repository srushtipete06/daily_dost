import type Dexie from 'dexie';
import type { Table } from 'dexie';
import type { Mutation } from '@simplecrm/shared';

export type RejectionStatus = 'open' | 'retrying' | 'retried' | 'dismissed' | 'uncertain';

export interface RejectionRecord {
  id: string;
  mutation: Mutation;
  reason: string;
  createdAt: number;
  status: RejectionStatus;
  retryMutationId?: string;
}

export class RejectionInbox {
  constructor(
    private readonly database: Dexie,
    private readonly records: Table<RejectionRecord, string>,
    private readonly outbox: Table<Mutation, string>,
  ) {}

  async record(mutation: Mutation, reason: string): Promise<void> {
    await this.records.put({
      id: mutation.id,
      mutation,
      reason,
      createdAt: Date.now(),
      status: 'open',
    });
  }

  async retry(id: string, retryMutation: (mutation: Mutation, retryId: string) => Promise<string>): Promise<string> {
    const retryId = crypto.randomUUID();
    const record = await this.database.transaction('rw', this.records, async () => {
      const current = await this.records.get(id);
      if (!current || !['open', 'uncertain'].includes(current.status)) {
        throw new Error('Rejected change is no longer available to retry');
      }
      await this.records.update(id, { status: 'retrying', retryMutationId: retryId });
      return current;
    });

    try {
      await retryMutation(record.mutation, retryId);
      await this.records.update(id, { status: 'retried' });
      return retryId;
    } catch (error) {
      if (!(await this.outbox.get(retryId))) {
        await this.records.update(id, { status: record.status, retryMutationId: undefined });
      }
      throw error;
    }
  }

  async dismiss(id: string): Promise<void> {
    await this.database.transaction('rw', this.records, async () => {
      const record = await this.records.get(id);
      if (!record || !['open', 'uncertain'].includes(record.status)) {
        throw new Error('Rejected change is no longer available to dismiss');
      }
      await this.records.update(id, { status: 'dismissed' });
    });
  }

  async recoverPendingRetries(): Promise<void> {
    const pending = await this.records.where('status').equals('retrying').toArray();
    for (const record of pending) {
      const retryId = record.retryMutationId;
      if (!retryId) {
        await this.records.update(record.id, { status: 'uncertain' });
        continue;
      }
      const queued = await this.outbox.get(retryId);
      const rejected = await this.records.get(retryId);
      await this.records.update(record.id, {
        status: queued || rejected ? 'retried' : 'uncertain',
      });
    }
  }
}
