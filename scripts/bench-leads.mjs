#!/usr/bin/env node
// B28 · How long the lead list takes to answer a query over 50,000 leads, on this machine.
// Run after `npm run build` (it uses @simplecrm/shared's built output). Fails above the budget,
// so a change that makes the list slow is caught in CI, not by a rep with a big workspace.
//
// What it measures is the work done on every keystroke and filter click: filter + search + sort
// of the whole local copy. Rendering is bounded separately: the list is virtualised (B5), so the
// DOM holds the rows in view (about 20) whatever the count.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { applyLeadQuery, EMPTY_LEAD_QUERY, formatHlc } = require('../packages/shared/dist/index.js');

const N = 50_000, BUDGET_MS = 100, RUNS = 7;
const stages = ['New', 'Talking', 'Interested', 'Proposal', 'Negotiation', 'Won', 'Lost'];
const sources = ['WhatsApp', 'Website', 'Referral', 'Walk-in', 'Call'];
const t0 = Date.UTC(2026, 0, 1);
const leads = Array.from({ length: N }, (_, i) => ({
  id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
  _clocks: { name: formatHlc(t0 + i * 60_000, 0, 'b'), stage: formatHlc(t0 + i * 90_000, 0, 'b') },
  name: `Lead ${i}`, company: `Company ${i % 997}`, interest: i % 3 ? '2BHK' : 'Plot', phone: `+9198${String(i).padStart(8, '0')}`,
  stage: stages[i % stages.length], temp: ['Hot', 'Warm', 'Cold'][i % 3], source: sources[i % sources.length],
  tags: i % 10 ? [] : ['vip'], ownerId: i % 4 ? 'me' : 'other', valueMinor: (i * 7919) % 10_000_000, currency: 'INR',
}));

const cases = {
  'no filter, newest first': { ...EMPTY_LEAD_QUERY },
  'search "company 4"': { ...EMPTY_LEAD_QUERY, q: 'company 4' },
  'stage + temp + source, by value': { ...EMPTY_LEAD_QUERY, stages: ['Proposal', 'Negotiation'], temps: ['Hot'], sources: ['WhatsApp'], sort: 'value' },
  'tag + owner + date range': { ...EMPTY_LEAD_QUERY, tags: ['vip'], owner: 'me', from: '2026-01-10', to: '2026-01-30' },
  'sort by stage (pipeline order)': { ...EMPTY_LEAD_QUERY, sort: 'stage', dir: 'asc' },
};

let failed = 0;
console.log(`lead query over ${N.toLocaleString('en-IN')} leads, median of ${RUNS} runs (budget ${BUDGET_MS} ms)`);
for (const [name, q] of Object.entries(cases)) {
  applyLeadQuery(leads, q, 'me', stages); // warm up
  const times = [];
  let rows = 0;
  for (let r = 0; r < RUNS; r++) {
    const s = performance.now();
    rows = applyLeadQuery(leads, q, 'me', stages).length;
    times.push(performance.now() - s);
  }
  const median = times.sort((a, b) => a - b)[Math.floor(RUNS / 2)];
  const over = median > BUDGET_MS;
  if (over) failed++;
  console.log(`${over ? 'OVER' : '  ok'}  ${name.padEnd(34)} ${median.toFixed(1).padStart(6)} ms  → ${rows} rows`);
}
process.exit(failed ? 1 : 0);
