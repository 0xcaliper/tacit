// Quote the same note at the top of each inventory band.
import { readFileSync, writeFileSync } from 'node:fs';
import { quoteStuckNote, validateStuckConfig } from '../btcswap-desk/lib/stuck-pricing.mjs';

const read = (path) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const cfg = validateStuckConfig({ ...JSON.parse(read('btcswap-desk/config.example.json')).stuck, paused: false });
const amount = 10000000000n, cap = cfg.totalStuckCap, rows = cfg.steps.map(([end]) => {
  const state = { trackedInventory: cap, dailyIntake: 0n, stuckInventory: cap * BigInt(end) / 10000n - amount };
  const payout = (stuckClass) => BigInt(quoteStuckNote({ cfg, state, outpoint: '00'.repeat(32) + ':0', amount,
    classification: { status: 'stuck', stuckClass }, now: () => 0 }).out);
  const pool = payout('pool_exit'), values = [payout('long_history'), pool, payout('other_unprovable'), amount * 91n / 100n - pool, amount * 9725n / 10000n - pool];
  return '| ' + end / 100 + '% | ' + values.map((v) => (Number(v) / 1e8).toFixed(2)).join(' | ') + ' |';
});
const path = 'docs/stuck-desk-model.md', doc = read(path), table = rows.join('\n');
if (process.argv.includes('--write')) writeFileSync(new URL('../' + path, import.meta.url), doc.replace(/^\| \d.*(?:\n\| \d.*)*/m, table));
else if (!process.argv.includes('--check')) console.log(table);
else if (doc.match(/^\| \d.*$/gm)?.join('\n') !== table) throw Error('Regenerate the stuck desk table with --write');
