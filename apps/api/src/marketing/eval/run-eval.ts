import { config } from 'dotenv';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AnthropicProvider } from '../llm.provider';
import type { Lang } from './checks';
import { formatReport, runEval } from './harness';

config({ path: resolve(__dirname, '../../../../../.env') });

/**
 * C24 · `npm run eval:ai -w @simplecrm/api [-- --lang hi --limit 10 --out report.json]`
 * Runs the golden set and the injection suite against the real model. Needs ANTHROPIC_API_KEY;
 * it costs real tokens (about 170 calls for a full run), so it is not part of CI.
 */
async function main() {
  const args = process.argv.slice(2);
  const arg = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
  if (!process.env.ANTHROPIC_API_KEY) {
    console.error('ANTHROPIC_API_KEY is not set. The eval calls the real model; set the key in .env first.');
    process.exit(2);
  }
  const lang = arg('lang') as Lang | undefined;
  const report = await runEval(new AnthropicProvider(), {
    langs: lang ? [lang] : undefined,
    limit: arg('limit') ? Number(arg('limit')) : undefined,
  });
  console.log(formatReport(report));
  const out = arg('out');
  if (out) writeFileSync(out, JSON.stringify(report, null, 2));
  process.exit(report.passed ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(2); });
