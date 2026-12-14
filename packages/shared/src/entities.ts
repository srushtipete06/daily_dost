import { z } from 'zod';
import type { Resource } from './rbac';

/**
 * The stage list a new tenant starts with. A16: stages are per-tenant data now, so this is a
 * default and an offline fallback — never a validation rule. Use the tenant's settings
 * (`resolveTenantSettings`, `openStages`) anywhere a real stage list is needed.
 */
export const DEFAULT_STAGES = ['New', 'Talking', 'Interested', 'Proposal', 'Negotiation', 'Won', 'Lost'] as const;

/** @deprecated A16 — use `openStages(settings)`. Kept so older clients keep compiling. */
export const OPEN_STAGES = DEFAULT_STAGES.filter((s) => s !== 'Won' && s !== 'Lost');
export const TEMPERATURES = ['Hot', 'Warm', 'Cold'] as const;

/**
 * B6 · The messages here are the ones people read. The server returns them in a 400's `issues`
 * and the web form shows them under each field (lead-form.ts), so both say the same thing.
 */
export const LEAD_MESSAGES = {
  name: 'Enter a name.',
  nameLong: 'A name can be at most 200 characters.',
  phone: 'Enter a phone number: 6 to 20 digits, with + ( ) - and spaces allowed.',
  email: 'Enter an email address like name@example.com.',
  stage: 'Choose a stage.',
  value: 'Enter an amount of zero or more, like 150000.',
  currency: 'Use a three-letter currency code, like INR.',
  nextActionAt: 'Enter a date and time for the next action.',
  tag: 'A tag can be at most 40 characters.',
  tags: 'A lead can have at most 30 tags.',
  long: (n: number) => `This can be at most ${n} characters.`,
} as const;

export const leadPatchSchema = z
  .object({
    name: z.string().trim().min(1, LEAD_MESSAGES.name).max(200, LEAD_MESSAGES.nameLong),
    company: z.string().max(200, LEAD_MESSAGES.long(200)).nullable(),
    phone: z.string().regex(/^\+?[0-9 ()-]{6,20}$/, LEAD_MESSAGES.phone).nullable(), // normalise to E.164 server-side
    email: z.string().email(LEAD_MESSAGES.email).nullable(),
    interest: z.string().max(300, LEAD_MESSAGES.long(300)).nullable(),
    source: z.string().max(80, LEAD_MESSAGES.long(80)).nullable(),
    stage: z.string().trim().min(1, LEAD_MESSAGES.stage).max(40), // membership checked against the tenant's stages, server-side
    temp: z.enum(TEMPERATURES),
    valueMinor: z.number({ invalid_type_error: LEAD_MESSAGES.value }).int(LEAD_MESSAGES.value).nonnegative(LEAD_MESSAGES.value), // paise/cents
    currency: z.string().length(3, LEAD_MESSAGES.currency),
    nextAction: z.string().max(300, LEAD_MESSAGES.long(300)).nullable(),
    nextActionAt: z.string().datetime(LEAD_MESSAGES.nextActionAt).nullable(),
    note: z.string().max(5000, LEAD_MESSAGES.long(5000)).nullable(),
    lostReason: z.string().max(300, LEAD_MESSAGES.long(300)).nullable(),
    tags: z.array(z.string().max(40, LEAD_MESSAGES.tag)).max(30, LEAD_MESSAGES.tags),
    waOptIn: z.boolean(),
    ownerId: z.string().uuid(),
    deletedAt: z.string().datetime().nullable(),
  })
  .partial();

export const taskPatchSchema = z
  .object({
    title: z.string().trim().min(1).max(300),
    dueAt: z.string().datetime().nullable(),
    priority: z.enum(['low', 'normal', 'high']),
    status: z.enum(['open', 'done']),
    assigneeId: z.string().uuid(),
    leadId: z.string().uuid().nullable(),
    deletedAt: z.string().datetime().nullable(),
  })
  .partial();

export const notePatchSchema = z
  .object({
    leadId: z.string().uuid(),
    body: z.string().trim().min(1).max(5000),
    kind: z.enum(['note', 'call', 'meeting']),
    authorId: z.string().uuid(),
    deletedAt: z.string().datetime().nullable(),
  })
  .partial();

/**
 * A12 · Stage history is written by the server only. The empty schema is the point: there is no
 * field a client may set, and SyncService rejects any mutation against a read-only entity.
 */
export const leadStageHistoryPatchSchema = z.object({}).partial();

/** Outbound WhatsApp message created by a client; server fixes direction/status. */
export const messagePatchSchema = z
  .object({
    leadId: z.string().uuid(),
    body: z.string().max(4096),
    templateName: z.string().max(100).nullable(),
    templateVars: z.array(z.string()).max(20).nullable(),
  })
  .partial();

export interface SyncEntityDef {
  /** SQL table */
  table: string;
  /** RBAC resource */
  resource: Resource;
  /** column holding the owner used for own/team scoping */
  ownerField: string;
  /** fields a client may write (camelCase; column = snake_case) */
  writable: string[];
  /** extra fields sent to clients but never accepted from them */
  readonly: string[];
  schema: z.ZodTypeAny;
  /**
   * A8 · Rows whose visibility is their parent lead's, not their own author's or sender's.
   *
   * A note written by a manager on an exec's lead belongs to that lead: the exec must see it,
   * and must lose it when the lead is reassigned away. `ownerField` stays as authorship — who
   * wrote it — and this says where the *permission* comes from.
   */
  visibility?: { parentTable: string; parentColumn: string; via: string };
}

/** The lead a note or message hangs off; the owner of that lead decides who may see it. */
const VIA_LEAD = { parentTable: 'leads', parentColumn: 'lead_id', via: 'leadId' } as const;

export const SYNC_ENTITIES: Record<string, SyncEntityDef> = {
  leads: {
    table: 'leads', resource: 'lead', ownerField: 'ownerId',
    writable: Object.keys(leadPatchSchema.shape),
    readonly: ['lastInboundAt'], schema: leadPatchSchema,
  },
  tasks: {
    table: 'tasks', resource: 'task', ownerField: 'assigneeId',
    writable: Object.keys(taskPatchSchema.shape),
    readonly: [], schema: taskPatchSchema,
  },
  notes: {
    table: 'notes', resource: 'note', ownerField: 'authorId',
    writable: Object.keys(notePatchSchema.shape),
    readonly: [], schema: notePatchSchema, visibility: VIA_LEAD,
  },
  messages: {
    table: 'messages', resource: 'message', ownerField: 'ownerId',
    writable: Object.keys(messagePatchSchema.shape),
    readonly: ['direction', 'status', 'waMessageId', 'error', 'ownerId', 'createdAt'],
    schema: messagePatchSchema, visibility: VIA_LEAD,
  },
  leadStageHistory: {
    table: 'lead_stage_history', resource: 'lead', ownerField: 'ownerId',
    writable: [],
    readonly: ['leadId', 'fromStage', 'toStage', 'actorId', 'at', 'ownerId'],
    schema: leadStageHistoryPatchSchema,
  },
};

/** Entities the server writes and clients only read. A push against one of these is rejected. */
export const isReadOnlyEntity = (entity: string) => SYNC_ENTITIES[entity]?.writable.length === 0;

export type EntityName = keyof typeof SYNC_ENTITIES;
export const camelToSnake = (s: string) => s.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase());
export const snakeToCamel = (s: string) => s.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
