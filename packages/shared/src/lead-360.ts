import { rowTimes } from './lead-query';
import type { SyncRow } from './lww';
import { missingLostReason } from './won-lost';

// ------------------------------------------------------------------ B8 · timeline

export type TimelineKind = 'note' | 'call' | 'meeting' | 'message_in' | 'message_out' | 'stage' | 'task' | 'task_done';

export interface TimelineEvent {
  /** Unique across kinds: `<entity>:<id>` (a done task also has its creation event). */
  key: string;
  kind: TimelineKind;
  /** ms epoch of when it happened — never when it reached this device. */
  at: number;
  title: string;
  detail?: string;
  rowId: string;
}

type Row = SyncRow & Record<string, unknown>;
const ms = (v: unknown) => (typeof v === 'string' ? Date.parse(v) : NaN);
const str = (v: unknown) => (typeof v === 'string' ? v : '');

/**
 * B8 · One lead's history as a single list, newest first, ordered by **event time**: a note
 * written offline on Monday and synced on Wednesday sits on Monday. Each kind says when it
 * happened in its own way:
 *
 *  - notes / calls / meetings — the first write of the row (its earliest field clock);
 *  - messages — `createdAt` from the server, else the first write;
 *  - stage changes — `at`, stamped by the server as the change was applied;
 *  - tasks — created at the first write; done when `status` last changed to done.
 *
 * Ties break by key, so the order never flickers between renders.
 */
export function buildTimeline(rows: { notes?: Row[]; messages?: Row[]; stageHistory?: Row[]; tasks?: Row[] }): TimelineEvent[] {
  const out: TimelineEvent[] = [];
  const live = (r: Row) => !r.deletedAt;

  for (const n of (rows.notes ?? []).filter(live)) {
    const kind = (['call', 'meeting'].includes(str(n.kind)) ? n.kind : 'note') as TimelineKind;
    out.push({ key: `notes:${n.id}`, kind, at: rowTimes(n).created, rowId: n.id,
      title: kind === 'call' ? 'Call logged' : kind === 'meeting' ? 'Meeting' : 'Note', detail: str(n.body) });
  }
  for (const m of (rows.messages ?? []).filter(live)) {
    const inbound = m.direction === 'in';
    const at = ms(m.createdAt);
    out.push({ key: `messages:${m.id}`, kind: inbound ? 'message_in' : 'message_out', rowId: m.id,
      at: Number.isFinite(at) ? at : rowTimes(m).created,
      title: inbound ? 'WhatsApp received' : `WhatsApp sent${m.status ? ` · ${m.status}` : ''}`, detail: str(m.body) });
  }
  for (const h of (rows.stageHistory ?? []).filter(live)) {
    const at = ms(h.at);
    out.push({ key: `leadStageHistory:${h.id}`, kind: 'stage', rowId: h.id,
      at: Number.isFinite(at) ? at : rowTimes(h).created,
      title: h.fromStage ? `${str(h.fromStage)} → ${str(h.toStage)}` : `Started in ${str(h.toStage)}` });
  }
  for (const t of (rows.tasks ?? []).filter(live)) {
    const due = ms(t.dueAt);
    out.push({ key: `tasks:${t.id}`, kind: 'task', at: rowTimes(t).created, rowId: t.id, title: `Task: ${str(t.title)}`,
      detail: Number.isFinite(due) ? `due ${new Date(due).toISOString()}` : undefined });
    const doneClock = t._clocks?.status;
    if (t.status === 'done' && doneClock) {
      out.push({ key: `tasks:${t.id}:done`, kind: 'task_done', at: Number(doneClock.split('-')[0]), rowId: t.id, title: `Done: ${str(t.title)}` });
    }
  }
  return out.sort((a, b) => b.at - a.at || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

// ------------------------------------------------------------------ B7 · moving a card

export type StageMove =
  | { action: 'none' }
  | { action: 'move'; patch: { stage: string } }
  | { action: 'ask_reason' }
  | { action: 'refuse'; why: string };

/**
 * B7 · What dropping a card on a column means. The board calls this for drag-and-drop and the
 * keyboard alike, so both obey the same guard: only real stages, only with permission, and the
 * lost stage only with a reason (B9).
 */
export function planStageMove(
  lead: { stage?: unknown; lostReason?: unknown },
  to: string,
  ws: { stages: string[]; lostStage: string },
  canEdit: boolean,
): StageMove {
  if (!canEdit) return { action: 'refuse', why: 'Your role can see this lead but not move it.' };
  if (!ws.stages.includes(to)) return { action: 'refuse', why: `"${to}" is not one of this workspace's stages.` };
  if (lead.stage === to) return { action: 'none' };
  if (missingLostReason(ws.lostStage, lead, { stage: to })) return { action: 'ask_reason' };
  return { action: 'move', patch: { stage: to } };
}

// ------------------------------------------------------------------ B10 · import mapping

/** What a CSV column can be mapped to. The server (A15) accepts exactly these. */
export const LEAD_IMPORT_FIELDS = ['name', 'company', 'phone', 'email', 'interest', 'source', 'stage', 'temp', 'valueMinor', 'note'] as const;
export type LeadImportField = (typeof LEAD_IMPORT_FIELDS)[number];

const SYNONYMS: Record<LeadImportField, string[]> = {
  name: ['name', 'full name', 'fullname', 'contact', 'contact name', 'customer', 'customer name', 'lead', 'lead name', 'person'],
  company: ['company', 'company name', 'organisation', 'organization', 'org', 'business', 'firm'],
  phone: ['phone', 'phone number', 'mobile', 'mobile number', 'mobile no', 'cell', 'contact number', 'whatsapp', 'whatsapp number', 'tel', 'telephone'],
  email: ['email', 'e mail', 'email address', 'e mail address', 'mail', 'email id'],
  interest: ['interest', 'interested in', 'requirement', 'product', 'looking for', 'enquiry', 'inquiry'],
  source: ['source', 'lead source', 'channel', 'came from'],
  stage: ['stage', 'status', 'pipeline stage', 'lead status'],
  temp: ['temp', 'temperature', 'priority', 'hotness', 'rating'],
  valueMinor: ['value', 'amount', 'deal value', 'budget', 'potential', 'price', 'value minor', 'valueminor'],
  note: ['note', 'notes', 'remarks', 'remark', 'comment', 'comments', 'description'],
};
const norm = (h: string) => h.toLowerCase().replace(/[_\-.]+/g, ' ').replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();

/**
 * B10 · A first guess at which column is which, from the headers people actually write
 * ("Mobile No.", "Customer Name", "Lead Status"). Each field is used at most once, by the first
 * column that names it; everything else starts unmapped ('') and the person decides.
 */
export function guessImportMapping(headers: string[]): Record<string, LeadImportField | ''> {
  const used = new Set<LeadImportField>();
  const out: Record<string, LeadImportField | ''> = {};
  for (const h of headers) {
    const n = norm(h);
    const field = (LEAD_IMPORT_FIELDS.find((f) => !used.has(f) && SYNONYMS[f].includes(n)) ?? '') as LeadImportField | '';
    if (field) used.add(field);
    out[h] = field;
  }
  return out;
}

/**
 * B10 · The first rows of a CSV, for the mapping screen's preview: quoted fields, doubled quotes,
 * commas and line breaks inside quotes, CRLF, and a leading byte-order mark (Excel adds one).
 * The server parses the whole file itself; this only has to show the person what they picked.
 */
export function previewCsv(text: string, maxRows = 6): string[][] {
  const s = text.replace(/^﻿/, '');
  const rows: string[][] = [];
  let row: string[] = [], field = '', quoted = false, i = 0;
  const endField = () => { row.push(field); field = ''; };
  const endRow = () => { endField(); if (row.some((c) => c !== '')) rows.push(row); row = []; };
  while (i < s.length && rows.length < maxRows) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"' && s[i + 1] === '"') { field += '"'; i += 2; continue; }
      if (ch === '"') { quoted = false; i++; continue; }
      field += ch; i++; continue;
    }
    if (ch === '"' && field === '') { quoted = true; i++; continue; }
    if (ch === ',') { endField(); i++; continue; }
    if (ch === '\r' && s[i + 1] === '\n') { endRow(); i += 2; continue; }
    if (ch === '\n' || ch === '\r') { endRow(); i++; continue; }
    field += ch; i++;
  }
  if (rows.length < maxRows && (field !== '' || row.length)) endRow();
  return rows;
}
