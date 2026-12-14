#!/usr/bin/env node
// B28 · Bundle budget. Run after `npm run build`; fails CI when the web app's JavaScript grows
// past what a mid-range phone on a slow connection should have to download before the first
// screen. Sizes are gzipped, which is what goes over the wire.
//
// To raise a budget, change it here in the same PR that needs it, and say why in that PR.
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { join } from 'node:path';

const BUDGET_KB = {
  entry: 130,     // the shell: React, router, Dexie, the sync engine, shared schemas (measured 114 at B28)
  route: 25,      // any one lazily loaded screen (largest at B28: the lead list, ~4)
  totalJs: 200,   // every script the app can load
  css: 10,
};

const dist = 'apps/web/dist';
if (!existsSync(dist)) { console.error(`${dist} not found: run npm run build first`); process.exit(2); }
const html = readFileSync(join(dist, 'index.html'), 'utf8');
const entryName = /<script[^>]+src="\/?assets\/([^"]+\.js)"/.exec(html)?.[1];
const files = readdirSync(join(dist, 'assets'));
const kb = (f) => gzipSync(readFileSync(join(dist, 'assets', f))).length / 1024;

let failed = 0;
const line = (name, size, limit) => {
  const over = size > limit;
  if (over) failed++;
  console.log(`${over ? 'OVER' : '  ok'}  ${name.padEnd(34)} ${size.toFixed(1).padStart(7)} kB  (budget ${limit} kB)`);
};

let total = 0;
for (const f of files.filter((x) => x.endsWith('.js')).sort()) {
  const size = kb(f); total += size;
  line(f === entryName ? `${f} (entry)` : f, size, f === entryName ? BUDGET_KB.entry : BUDGET_KB.route);
}
line('all JavaScript', total, BUDGET_KB.totalJs);
for (const f of files.filter((x) => x.endsWith('.css'))) line(f, kb(f), BUDGET_KB.css);
if (!entryName) { console.log('OVER  could not find the entry script in index.html'); failed++; }

console.log(failed ? `\n${failed} over budget` : '\nbundle within budget');
process.exit(failed ? 1 : 0);
