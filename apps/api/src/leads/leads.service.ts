import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { canOnRow, LEAD_IMPORT_FIELDS, uuidv7, visibleOwnerIds, type Actor } from '@simplecrm/shared';
import { DbService } from '../db/db.service';
import { normalizePhone } from '../common/phone';
import { parseCsv, toCsv } from '../common/csv';
import { TenantSettingsService } from '../tenant/tenant-settings.service';
import { lockChangeLogTenant, serverInsert, serverUpdate } from '../sync/row-store';

export interface DuplicateCandidate {
  id: string;
  name: string;
  company: string | null;
  phone: string | null;
  email: string | null;
  ownerId: string;
  stage: string;
  /** Why this row is a candidate, strongest first. */
  reasons: ('phone' | 'email' | 'name+company')[];
  /** False when the candidate belongs to someone this actor cannot see. */
  visible: boolean;
}

/** B10: one list, shared with the web import wizard. */
export const IMPORT_FIELDS = LEAD_IMPORT_FIELDS;
export type ImportField = (typeof IMPORT_FIELDS)[number];

export interface ImportRowReport {
  row: number;
  action: 'create' | 'skip' | 'error';
  reason?: string;
  duplicateOf?: string;
  name?: string;
}

export interface ImportReport {
  dryRun: boolean;
  total: number;
  created: number;
  skipped: number;
  errors: number;
  rows: ImportRowReport[];
}

const MAX_IMPORT_ROWS = 5000;

@Injectable()
export class LeadsService {
  constructor(private db: DbService, private settings: TenantSettingsService) {}

  // ---------------------------------------------------------------- A13 · duplicates
  /**
   * Candidates for a lead that is about to be created or was created offline. Phone and email are
   * compared exactly (both are normalised on write), name+company case-insensitively — enough to
   * catch the real case, two people adding the same walk-in, without guessing.
   *
   * Rows the actor cannot see are still reported, without contact details: hiding them entirely
   * would let two reps create the same lead forever, and a manager needs to know a merge is needed.
   */
  async dedupeCheck(tenantId: string, actor: Actor, input: { phone?: string | null; email?: string | null; name?: string | null; company?: string | null; excludeId?: string }) {
    const settings = await this.settings.get(tenantId);
    const phone = normalizePhone(input.phone, settings.defaultRegion as never).value;
    const email = input.email?.trim().toLowerCase() || null;
    const name = input.name?.trim().toLowerCase() || null;
    const company = input.company?.trim().toLowerCase() || null;
    if (!phone && !email && !name) return { candidates: [] as DuplicateCandidate[] };

    return this.db.tx(tenantId, async (c) => {
      const rows = (await c.query(
        `select id, name, company, phone, email, owner_id, stage
           from leads
          where deleted_at is null
            and ($4::uuid is null or id <> $4)
            and ( ($1::text is not null and phone = $1)
               or ($2::text is not null and lower(email) = $2)
               or ($3::text is not null and lower(name) = $3) )
          limit 50`,
        [phone, email, name, input.excludeId ?? null])).rows;

      const candidates: DuplicateCandidate[] = [];
      for (const r of rows) {
        const reasons: DuplicateCandidate['reasons'] = [];
        if (phone && r.phone === phone) reasons.push('phone');
        if (email && (r.email ?? '').toLowerCase() === email) reasons.push('email');
        if (name && (r.name ?? '').toLowerCase() === name && company && (r.company ?? '').toLowerCase() === company) reasons.push('name+company');
        if (!reasons.length) continue;
        const visible = canOnRow(actor, 'lead:read', r.owner_id);
        candidates.push({
          id: r.id,
          name: visible ? r.name : 'Another user’s lead',
          company: visible ? r.company : null,
          phone: !visible ? null : (actor.role === 'viewer' ? '[phone]' : r.phone),
          email: !visible ? null : (actor.role === 'viewer' ? '[email]' : r.email),
          ownerId: r.owner_id,
          stage: r.stage,
          reasons,
          visible,
        });
      }
      candidates.sort((a, b) => b.reasons.length - a.reasons.length);
      return { candidates };
    });
  }

  /**
   * Merges `duplicateId` into `targetId`: the target keeps every value it has, gains the ones it
   * is missing, and inherits the duplicate's notes, messages, tasks and stage history. The
   * duplicate is tombstoned, never hard-deleted, so other devices converge on the same result.
   */
  async merge(tenantId: string, actor: Actor, targetId: string, duplicateId: string) {
    if (targetId === duplicateId) throw new BadRequestException({ error: 'validation_failed', message: 'a lead cannot be merged into itself' });

    return this.db.tx(tenantId, async (c) => {
      await lockChangeLogTenant(c, tenantId);
      const [target, dup] = await Promise.all([this.lockLead(c, targetId), this.lockLead(c, duplicateId)]);
      // A merge needs `lead:update` on both rows, not `lead:delete` on the duplicate. Nothing is
      // lost: the duplicate keeps its row, points at the survivor and comes back if it is restored.
      // Requiring delete would leave the people who actually create duplicates — sales execs —
      // unable to clean up after themselves, which is the whole point of A13.
      for (const row of [target, dup])
        if (!canOnRow(actor, 'lead:update', row.owner_id)) throw new ForbiddenException('you cannot edit both of these leads');

      // Fill only the gaps: a merge must never overwrite something a human typed.
      const fill: Record<string, unknown> = {};
      for (const f of ['company', 'phone', 'email', 'interest', 'source', 'nextAction', 'note'] as const) {
        const col = f.replace(/[A-Z]/g, (ch) => '_' + ch.toLowerCase());
        if ((target[col] ?? null) === null && (dup[col] ?? null) !== null) fill[f] = dup[col];
      }
      if ((target.value_minor ?? 0) === 0 && (dup.value_minor ?? 0) > 0) fill.valueMinor = Number(dup.value_minor);
      const tags = [...new Set([...(target.tags ?? []), ...(dup.tags ?? [])])];
      if (tags.length !== (target.tags ?? []).length) fill.tags = tags;
      if (!target.wa_opt_in && dup.wa_opt_in) fill.waOptIn = true;
      if (Object.keys(fill).length) await serverUpdate(c, tenantId, 'leads', targetId, fill, actor.id);

      // Children follow the lead they describe.
      let moved = 0;
      for (const [table, entity] of [['notes', 'notes'], ['messages', 'messages'], ['tasks', 'tasks'], ['lead_stage_history', 'leadStageHistory']] as const) {
        const rows = (await c.query(`select id from ${table} where lead_id = $1`, [duplicateId])).rows;
        if (!rows.length) continue;
        for (const row of rows) await serverUpdate(c, tenantId, entity, row.id, { leadId: targetId }, actor.id);
        moved += rows.length;
      }

      await serverUpdate(c, tenantId, 'leads', duplicateId, {
        deletedAt: new Date().toISOString(),
        note: `Merged into ${target.name}`,
      }, actor.id);
      await c.query(
        `insert into audit_log(tenant_id, user_id, action, target, meta) values($1,$2,'lead.merge',$3,$4)`,
        [tenantId, actor.id, targetId, JSON.stringify({ duplicateId, filled: Object.keys(fill), movedRows: moved })]);

      return { merged: true, targetId, duplicateId, filled: Object.keys(fill), movedRows: moved };
    });
  }

  private async lockLead(c: PoolClient, id: string) {
    const row = (await c.query(`select * from leads where id = $1 and deleted_at is null for update`, [id])).rows[0];
    if (!row) throw new NotFoundException({ error: 'not_found', message: `lead ${id} not found` });
    return row;
  }

  // ---------------------------------------------------------------- A15 · import / export
  /**
   * Parses a CSV, reports what would happen row by row, and only writes when `dryRun` is false.
   * A dry run is the point: a 5 000-row file with three bad rows should tell you which three
   * before anything is created, which is what makes the feature safe to hand to a sales manager.
   */
  async import(
    tenantId: string, actor: Actor,
    input: { csv: string; mapping: Record<string, ImportField | ''>; dryRun?: boolean; ownerId?: string; skipDuplicates?: boolean },
  ): Promise<ImportReport> {
    const dryRun = input.dryRun !== false;
    const skipDuplicates = input.skipDuplicates !== false;
    const settings = await this.settings.get(tenantId);
    const table = parseCsv(input.csv);
    if (table.length < 2) throw new BadRequestException({ error: 'validation_failed', message: 'the file has a header row but no data rows' });

    const header = table[0].map((h) => h.trim());
    const body = table.slice(1);
    if (body.length > MAX_IMPORT_ROWS)
      throw new BadRequestException({ error: 'too_many_rows', message: `${body.length} rows; the limit is ${MAX_IMPORT_ROWS}` });

    const columns = header.map((h) => input.mapping[h] ?? '');
    if (!columns.includes('name'))
      throw new BadRequestException({ error: 'validation_failed', message: 'map one column to "name": a lead without a name cannot be created' });

    const owner = input.ownerId ?? actor.id;
    if (!canOnRow(actor, 'lead:create', owner)) throw new ForbiddenException('you cannot create leads for that owner');

    const report: ImportReport = { dryRun, total: body.length, created: 0, skipped: 0, errors: 0, rows: [] };
    // Duplicates within the file itself matter as much as duplicates already in the database.
    const seenInFile = new Map<string, number>();

    await this.db.tx(tenantId, async (c) => {
      for (let i = 0; i < body.length; i++) {
        const lineNo = i + 2; // 1-based, and the header is line 1
        const raw: Record<string, string> = {};
        columns.forEach((field, col) => { if (field) raw[field] = (body[i][col] ?? '').trim(); });

        const name = raw.name?.trim();
        if (!name) { report.rows.push({ row: lineNo, action: 'error', reason: 'name is empty' }); report.errors++; continue; }

        const phone = normalizePhone(raw.phone, settings.defaultRegion as never);
        if (raw.phone && !phone.valid) { report.rows.push({ row: lineNo, action: 'error', reason: `"${raw.phone}" is not a phone number`, name }); report.errors++; continue; }

        const email = raw.email ? raw.email.toLowerCase() : null;
        if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { report.rows.push({ row: lineNo, action: 'error', reason: `"${raw.email}" is not an email address`, name }); report.errors++; continue; }

        const stage = raw.stage || settings.stages[0];
        if (!settings.stages.includes(stage)) { report.rows.push({ row: lineNo, action: 'error', reason: `"${stage}" is not one of this workspace's stages`, name }); report.errors++; continue; }

        let valueMinor = 0;
        if (raw.valueMinor) {
          const n = Number(raw.valueMinor.replace(/[, ]/g, ''));
          if (!Number.isFinite(n) || n < 0) { report.rows.push({ row: lineNo, action: 'error', reason: `"${raw.valueMinor}" is not an amount`, name }); report.errors++; continue; }
          valueMinor = Math.round(n);
        }

        const key = phone.value ?? email ?? `name:${name.toLowerCase()}`;
        if (seenInFile.has(key)) {
          report.rows.push({ row: lineNo, action: 'skip', reason: `same as row ${seenInFile.get(key)} in this file`, name });
          report.skipped++; continue;
        }
        seenInFile.set(key, lineNo);

        if (skipDuplicates) {
          const dup = (await c.query(
            `select id from leads where deleted_at is null and (($1::text is not null and phone = $1) or ($2::text is not null and lower(email) = $2)) limit 1`,
            [phone.value, email])).rows[0];
          if (dup) { report.rows.push({ row: lineNo, action: 'skip', reason: 'already in the workspace', duplicateOf: dup.id, name }); report.skipped++; continue; }
        }

        report.rows.push({ row: lineNo, action: 'create', name });
        report.created++;
        if (dryRun) continue;

        await serverInsert(c, tenantId, 'leads', uuidv7(), {
          name, company: raw.company || null, phone: phone.value, email,
          interest: raw.interest || null, source: raw.source || 'Import',
          stage, temp: raw.temp || 'Warm', valueMinor, currency: settings.currency,
          note: raw.note || null, tags: [], waOptIn: false, ownerId: owner,
        }, actor.id);
      }

      if (!dryRun)
        await c.query(`insert into audit_log(tenant_id, user_id, action, target, meta) values($1,$2,'lead.import','leads',$3)`,
          [tenantId, actor.id, JSON.stringify({ total: report.total, created: report.created, skipped: report.skipped, errors: report.errors })]);
    });

    return report;
  }

  /** Permission-gated and always audited: an export is a copy of the customer list leaving the building. */
  async exportCsv(tenantId: string, actor: Actor) {
    const scope = visibleOwnerIds(actor, 'export:read');
    if (!scope) throw new ForbiddenException('you cannot export leads');

    return this.db.tx(tenantId, async (c) => {
      const rows = (await c.query(
        scope === 'all'
          ? `select * from leads where deleted_at is null order by created_at`
          : `select * from leads where deleted_at is null and owner_id = any($1) order by created_at`,
        scope === 'all' ? [] : [scope])).rows;

      await c.query(`insert into audit_log(tenant_id, user_id, action, target, meta) values($1,$2,'lead.export','leads',$3)`,
        [tenantId, actor.id, JSON.stringify({ rows: rows.length, scope: scope === 'all' ? 'all' : 'own/team' })]);

      const headers = ['id', 'name', 'company', 'phone', 'email', 'interest', 'source', 'stage', 'temp', 'valueMinor', 'currency', 'ownerId', 'createdAt'];
      return {
        filename: `leads-${new Date().toISOString().slice(0, 10)}.csv`,
        rows: rows.length,
        csv: toCsv(headers, rows.map((r) => ({
          id: r.id, name: r.name, company: r.company, phone: r.phone, email: r.email,
          interest: r.interest, source: r.source, stage: r.stage, temp: r.temp,
          valueMinor: r.value_minor, currency: r.currency, ownerId: r.owner_id,
          createdAt: r.created_at?.toISOString?.() ?? r.created_at,
        }))),
      };
    });
  }
}
