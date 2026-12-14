import { describe, expect, it } from 'vitest';
import { formatHlc } from './hlc';
import { buildTimeline, guessImportMapping, planStageMove, previewCsv } from './lead-360';

const T = (h: number) => Date.UTC(2026, 11, 7, h);
const clocks = (at: number, fields: string[]) => Object.fromEntries(fields.map((f) => [f, formatHlc(at, 0, 'd')]));

describe('B8 · lead timeline', () => {
  it('orders by when things happened, not when they arrived', () => {
    const tl = buildTimeline({
      // written offline at 09:00, so its clocks say 09:00, whatever order sync delivered it in
      notes: [{ id: 'n1', _clocks: clocks(T(9), ['body', 'kind']), body: 'Visited site', kind: 'note' }],
      messages: [{ id: 'm1', _clocks: clocks(T(15), ['body']), body: 'Is it available?', direction: 'in', createdAt: new Date(T(11)).toISOString() }],
      stageHistory: [{ id: 'h1', _clocks: {}, fromStage: 'New', toStage: 'Proposal', at: new Date(T(10)).toISOString() }],
      tasks: [{ id: 't1', _clocks: { ...clocks(T(8), ['title']), status: formatHlc(T(12), 0, 'd') }, title: 'Send quote', status: 'done' }],
    });
    expect(tl.map((e) => e.key)).toEqual(['tasks:t1:done', 'messages:m1', 'leadStageHistory:h1', 'notes:n1', 'tasks:t1']);
    expect(tl.map((e) => e.kind)).toEqual(['task_done', 'message_in', 'stage', 'note', 'task']);
  });

  it('names calls, outbound messages and a lead’s first stage', () => {
    const tl = buildTimeline({
      notes: [{ id: 'c', _clocks: clocks(T(1), ['body']), body: 'Discussed price', kind: 'call' }],
      messages: [{ id: 'o', _clocks: clocks(T(2), ['body']), body: 'Here is the brochure', direction: 'out', status: 'delivered' }],
      stageHistory: [{ id: 's', _clocks: {}, fromStage: null, toStage: 'New', at: new Date(T(0)).toISOString() }],
    });
    expect(tl.map((e) => e.title)).toEqual(['WhatsApp sent · delivered', 'Call logged', 'Started in New']);
  });

  it('leaves out deleted rows and is stable on ties', () => {
    const same = clocks(T(5), ['body']);
    const tl = buildTimeline({ notes: [
      { id: 'b', _clocks: same, body: 'b' }, { id: 'a', _clocks: same, body: 'a' }, { id: 'x', _clocks: same, body: 'x', deletedAt: '2026-12-07T00:00:00Z' },
    ] });
    expect(tl.map((e) => e.rowId)).toEqual(['a', 'b']);
  });
});

describe('B7 · moving a card', () => {
  const ws = { stages: ['New', 'Proposal', 'Won', 'Lost'], lostStage: 'Lost' };
  it('moves between real stages', () => {
    expect(planStageMove({ stage: 'New' }, 'Proposal', ws, true)).toEqual({ action: 'move', patch: { stage: 'Proposal' } });
    expect(planStageMove({ stage: 'New' }, 'New', ws, true)).toEqual({ action: 'none' });
  });
  it('asks why before Lost, and refuses without permission or onto a stage that does not exist', () => {
    expect(planStageMove({ stage: 'Proposal' }, 'Lost', ws, true)).toEqual({ action: 'ask_reason' });
    expect(planStageMove({ stage: 'Proposal', lostReason: 'No budget' }, 'Lost', ws, true).action).toBe('move');
    expect(planStageMove({ stage: 'New' }, 'Proposal', ws, false).action).toBe('refuse');
    expect(planStageMove({ stage: 'New' }, 'Site visit', ws, true).action).toBe('refuse');
  });
});

describe('B10 · import mapping', () => {
  it('recognises the headers people write', () => {
    expect(guessImportMapping(['Customer Name', 'Mobile No.', 'E-mail', 'Lead Status', 'Deal Value', 'Remarks', 'Branch']))
      .toEqual({ 'Customer Name': 'name', 'Mobile No.': 'phone', 'E-mail': 'email', 'Lead Status': 'stage', 'Deal Value': 'valueMinor', Remarks: 'note', Branch: '' });
  });
  it('uses each field once, for the first column that names it', () => {
    expect(guessImportMapping(['Phone', 'Mobile', 'name'])).toEqual({ Phone: 'phone', Mobile: '', name: 'name' });
  });
});

describe('B10 · CSV preview', () => {
  it('reads quoted fields, commas and line breaks inside quotes, CRLF and a BOM', () => {
    const csv = '﻿Name,Company,Note\r\n"Shah, Asha","Acme ""Pvt""","line one\nline two"\r\nBilal,,\r\n';
    expect(previewCsv(csv)).toEqual([['Name', 'Company', 'Note'], ['Shah, Asha', 'Acme "Pvt"', 'line one\nline two'], ['Bilal', '', '']]);
  });
  it('stops after the rows it was asked for and skips blank lines', () => {
    expect(previewCsv('a\n\nb\nc\nd', 2)).toEqual([['a'], ['b']]);
    expect(previewCsv('x,y')).toEqual([['x', 'y']]);
  });
});
