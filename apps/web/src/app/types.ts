/**
 * Client-side row shapes. These mirror `packages/shared` entities and are owned by app/ because
 * every feature needs them. When A3 publishes OpenAPI, generate these instead of hand-writing them.
 */
import type { SyncRow } from '@simplecrm/shared';

export type Lead = SyncRow & {
  name: string; company?: string | null; phone?: string | null; email?: string | null; interest?: string | null;
  stage: string; temp: string; valueMinor: number; currency: string; nextAction?: string | null;
  note?: string | null; ownerId: string; waOptIn?: boolean; lastInboundAt?: string | null;
  source?: string | null; tags?: string[];
};
export type Task = SyncRow & { title: string; dueAt?: string | null; status: 'open' | 'done'; assigneeId: string; leadId?: string | null };
export type Note = SyncRow & { leadId: string; body: string; kind: string; authorId: string };
export type Message = SyncRow & { leadId: string; body: string; direction: 'in' | 'out'; status: string; createdAt?: string; error?: string };
