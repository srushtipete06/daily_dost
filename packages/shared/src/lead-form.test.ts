import { describe, expect, it } from 'vitest';
import { LEAD_MESSAGES, leadPatchSchema } from './entities';
import { draftToLeadPatch, emptyLeadDraft, normaliseTag, parseMoney, type LeadDraft, type LeadFormErrors } from './lead-form';

const ws = { stages: ['New', 'Won', 'Lost'], sources: ['WhatsApp', 'Website'] };
const OWNER = '11111111-1111-4111-8111-111111111111';
const draft = (p: Partial<LeadDraft> = {}): LeadDraft => ({ ...emptyLeadDraft({ stage: 'New', currency: 'INR', ownerId: OWNER }), name: 'Asha', ...p });
const errorsOf = (p: Partial<LeadDraft>): LeadFormErrors => { const r = draftToLeadPatch(draft(p), ws); return r.ok ? {} : r.errors; };

describe('B6 · lead form', () => {
  it('turns a good draft into the patch the server takes', () => {
    const r = draftToLeadPatch(draft({
      company: ' Acme ', phone: '+91 98765 43210', email: 'asha@acme.in', source: 'WhatsApp', value: '1,50,000.50',
      tags: ['#VIP', 'new delhi', 'vip'], nextActionAt: '2026-12-20T10:30', waOptIn: true,
    }), ws);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.patch).toMatchObject({
      name: 'Asha', company: 'Acme', valueMinor: 15000050, currency: 'INR', tags: ['vip', 'new-delhi'],
      interest: null, note: null, waOptIn: true, ownerId: OWNER, stage: 'New',
    });
    expect(new Date(r.patch.nextActionAt as string).getTime()).toBe(new Date('2026-12-20T10:30').getTime());
    expect(leadPatchSchema.safeParse(r.patch).success).toBe(true);
  });

  it('gives the same messages the server gives, field by field', () => {
    expect(errorsOf({ name: '   ' }).name).toBe(LEAD_MESSAGES.name);
    expect(errorsOf({ phone: 'call me' }).phone).toBe(LEAD_MESSAGES.phone);
    expect(errorsOf({ email: 'asha@' }).email).toBe(LEAD_MESSAGES.email);
    expect(errorsOf({ value: 'lots' }).value).toBe(LEAD_MESSAGES.value);
    expect(errorsOf({ value: '-5' }).value).toBe(LEAD_MESSAGES.value);
    expect(errorsOf({ tags: ['x'.repeat(41)] }).tags).toBe(LEAD_MESSAGES.tag);
    // and the server's own parse of the same bad value says the same words
    const server = leadPatchSchema.safeParse({ email: 'asha@' });
    expect(!server.success && server.error.issues[0].message).toBe(LEAD_MESSAGES.email);
  });

  it('checks stage and source against this workspace', () => {
    expect(errorsOf({ stage: 'Imaginary' }).stage).toBe(LEAD_MESSAGES.stage);
    expect(errorsOf({ source: 'Carrier pigeon' }).source).toBeDefined();
    expect(errorsOf({ source: '' })).toEqual({});
  });

  it('reports every bad field at once, not one per attempt', () => {
    expect(Object.keys(errorsOf({ name: '', phone: 'x', email: 'y', value: 'z' })).sort()).toEqual(['email', 'name', 'phone', 'value']);
  });

  it('parses amounts the way people type them', () => {
    expect(parseMoney('')).toBe(0);
    expect(parseMoney('₹ 1,50,000')).toBe(15000000);
    expect(parseMoney('99.9')).toBe(9990);
    expect(parseMoney('1.234')).toBeNaN();
    expect(parseMoney('1e5')).toBeNaN();
  });

  it('normalises tags so #VIP and vip are one tag', () => {
    expect(normaliseTag('  #VIP ')).toBe('vip');
    expect(normaliseTag('New  Delhi')).toBe('new-delhi');
  });
});

describe('C4 · editing a lead', () => {
  it('round-trips a saved lead through the form unchanged, so an untouched save sends nothing', async () => {
    const { leadToDraft, changedLeadFields } = await import('./lead-form');
    const saved = {
      name: 'Asha', company: 'Acme', phone: '+919876543210', email: null, interest: null, source: 'WhatsApp', stage: 'New',
      temp: 'Hot', valueMinor: 15000050, currency: 'INR', nextAction: null, nextActionAt: null, note: null,
      tags: ['vip'], waOptIn: true, ownerId: OWNER,
    };
    const r = draftToLeadPatch(leadToDraft(saved), ws);
    expect(r.ok).toBe(true);
    if (r.ok) expect(changedLeadFields(saved, r.patch)).toEqual({});
  });
  it('sends only what changed', async () => {
    const { leadToDraft, changedLeadFields } = await import('./lead-form');
    const saved = { name: 'Asha', stage: 'New', temp: 'Warm', valueMinor: 0, currency: 'INR', tags: [], waOptIn: false, ownerId: OWNER };
    const r = draftToLeadPatch({ ...leadToDraft(saved), temp: 'Hot', phone: '98765 43210' }, ws);
    expect(r.ok && changedLeadFields(saved, r.patch)).toEqual({ temp: 'Hot', phone: '98765 43210' });
  });
});
