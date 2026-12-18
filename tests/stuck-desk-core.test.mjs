import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { makeBurnDepositKit } from '../dapp/burn-deposit-bitcoin.js';
import { keccak_256, secp, sha256 } from '../dapp/vendor/tacit-deps.min.js';
import { makeMemoryStore } from '../fastbridge-lp/lib/store.mjs';
import { makeLineageCache, makeStuckIntake, parseOutpoint } from '../btcswap-desk/lib/stuck-intake.mjs';
import { makeIntakeLedger, makeQuoteLedger, quoteStuckNote, validateStuckConfig } from '../btcswap-desk/lib/stuck-pricing.mjs';

const fixture = (name) => JSON.parse(readFileSync(new URL('./fixtures/' + name + '.json', import.meta.url)));
const fix = { ...fixture('burndep-listing-purchase-2026-10-16'), ...fixture('pool-exit-tx-2026-11-07') };
const id = (prefix) => Object.keys(fix).find((k) => k.startsWith(prefix));
const exit = id('fbcd'), purchase = id('c654'), read = (k) => ({ ...JSON.parse(fix[k].json), confirmations: 9 });
const live = (opts) => makeStuckIntake({ fetchTx: read, c0Outpoints: [id('5782') + ':0'], ...opts }).classifyNote;
const tx = (n) => n.toString(16).padStart(64, '0'), op = (n, v = 0) => tx(n) + ':' + v;

test('tracking short-circuits Bitcoin, invalid outpoints fail before fetching', async () => {
  const ask = live({ tracking: () => new Map([[op(1), 'tracked']]), fetchTx: assert.fail });
  assert.equal((await ask(op(1))).reason, 'reflection_tracked');
  for (const bad of ['a:0', op(1, -1), op(2, 2 ** 32), op(1, '01')]) assert.throws(() => parseOutpoint(bad), { code: 'INVALID_OUTPOINT' });
});
test('both mainnet 0x6d exits and both child outputs rebuild from Esplora JSON alone', async () => {
  const f = fixture('pool-exit-lineage-2026-11-29'), cache = makeLineageCache();
  cache.setTx(f.txs[f.child].vin[0].txid, { kind: 'funding', confirmations: 9 });
  const ask = live({ cache, fetchTx: (k) => k === exit ? read(k) : { ...f.txs[k], confirmations: 9 }, fetchTxHex: assert.fail });
  for (const [k, v, root] of [[exit, 0, exit], [f.exit, 0, f.exit], [f.child, 0, f.exit], [f.child, 1, f.exit]]) {
    assert.deepEqual(await ask(k + ':' + v), { status: 'stuck', stuckClass: 'pool_exit', exitTxid: root,
      reason: 'shielded_pool_exit_0x6d', hopsTraced: Number(k !== root) });
  }
  assert.equal((await ask(exit + ':9')).status, 'unknown');
});
test('cold walk with distinct funding at every hop fits 255 and classifies 256', async () => {
  const { computeTxidInternal } = makeBurnDepositKit({ secp, sha256, keccak256: keccak_256 });
  const rev = (h) => Buffer.from(h, 'hex').reverse().toString('hex'), chain = new Map();
  const add = (hex) => {
    const k = rev(computeTxidInternal(hex).slice(2));
    chain.set(k, { hex, confirmations: 9 }); return k;
  };
  const split = fix[id('6837')].hex, leaf = id('5782');
  let parent = leaf;
  for (let i = 1; i <= 256; i++) {
    const funding = add(fix[id('9981')].hex.slice(0, -8) + tx(i).slice(-8));
    parent = add(split.replace(rev(id('9981')), rev(funding)).replace(rev(leaf), rev(parent)));
    if (i < 255) continue;
    let reads = 0;
    const r = await live({ fetchTx: (k) => { reads++; return chain.get(k); } })(parent + ':0');
    assert.deepEqual([reads, r.hopsTraced, r.status, r.stuckClass], [2 * i, i, i === 255 ? 'clean' : 'stuck', i === 255 ? undefined : 'long_history']);
  }
});
test('shared ancestors count once, splits, merges and self-sends keep the worst class', async () => {
  const cache = makeLineageCache(), ask = live({ cache, c0Outpoints: [op(0)] });
  const add = (i, ...vins) => cache.setTx(tx(i), { kind: 'cxfer', confirmations: 9, outputs: [0, 1], vins, binds: vins.map(() => true) });
  add(1, op(0));
  add(257, op(1), op(1, 1)); // two outputs from the same parent
  add(258, op(1), op(1, 2)); // no such output
  assert.deepEqual([(await ask(op(257))).hopsTraced, (await ask(op(258))).status], [2, 'unknown']);
  add(300, op(0), exit + ':0');
  for (let i = 301; i < 350; i++) add(i, op(i - 1));
  for (const k of [op(300), op(300, 1), op(304), op(349)]) assert.equal((await ask(k)).exitTxid, exit);
  const short = live({ cache, c0Outpoints: [op(0)], maxHops: 1 });
  cache.setTx(tx(2), { kind: 'other_unprovable', confirmations: 9 });
  add(3, op(2)); add(4, op(1), op(3)); add(5, exit + ':0', op(3));
  assert.equal((await short(op(349))).stuckClass, 'pool_exit');
  for (const k of [op(4), op(5)]) assert.equal((await short(k)).stuckClass, 'other_unprovable');
});
test('script-path note spends never trace clean', async () => {
  const f = fixture('pool-exit-lineage-2026-11-29'), j = f.txs[f.child], cache = makeLineageCache();
  j.vin[1].witness = j.vin[0].witness;
  cache.setTx(j.vin[0].txid, { kind: 'funding', confirmations: 9 });
  const ask = live({ cache, c0Outpoints: [f.exit + ':0'], fetchTx: () => ({ ...j, confirmations: 9 }) });
  assert.equal((await ask(f.child + ':0')).stuckClass, 'other_unprovable');
});
test('axfer skips both funding vins but SINGLE does not bind, shared reads are bounded', async () => {
  const seen = [], ask = live({ fetchTx: (k) => { seen.push(k); return read(k); }, fetchTxHex: (k) => fix[k].hex });
  const a = ask(purchase + ':0'); assert.equal(a, ask(purchase + ':0'));
  assert.deepEqual([await a, seen], [{ status: 'stuck', reason: 'other_unprovable', stuckClass: 'other_unprovable', exitTxid: purchase, hopsTraced: 2 }, [purchase, id('6837'), id('9981')]]);
  assert.equal((await live({ maxNodesFetched: 1, fetchTxHex: (k) => fix[k].hex })(purchase + ':0')).reason, 'node_budget');
  assert.equal((await live({ timeBudgetMs: 5, fetchTx: () => new Promise(() => {}) })(exit + ':0')).reason, 'timeout');
});
test('LRU, negative TTL, stable restart, missing and torn files', async (t) => {
  const dir = mkdtempSync(tmpdir() + '/lineage-'), filePath = dir + '/sub/cache.json';
  t.after(() => rmSync(dir, { recursive: true }));
  const open = () => makeLineageCache({ filePath, maxTxEntries: 2, now: () => time });
  let time = 0, reads = 0;
  for (const j of [null, { confirmations: 0 }, { confirmations: 1, hex: '00' }, read(purchase)]) {
    assert.equal((await live({ cache: open(), fetchTx: () => j })(exit + ':0')).status, 'unknown');
    assert.equal(existsSync(filePath), false);
  }
  open().setVerdict('tip', { status: 'clean' }, 6);
  assert.equal(existsSync(filePath), false);
  const cache = open(), ask = live({ cache, fetchTx: (k) => ++reads === 1 ? null : read(k) });
  for (let i = 0; i < 2; i++) assert.equal((await ask(exit + ':0')).status, 'unknown');
  assert.equal(reads, 1);
  time = 30000; assert.equal((await ask(exit + ':0')).status, 'stuck');
  cache.setTx('a', { confirmations: 6 }); cache.getTx(exit); cache.setTx('b', { confirmations: 6 });
  assert.equal(cache.getTx('a'), undefined);
  cache.setVerdict('tip', { status: 'clean' }, 6);
  assert.deepEqual([open().getVerdict('tip'), open().getTx('b')], [undefined, undefined]);
  assert.equal((await live({ cache: open(), maxNodesFetched: 0 })(exit + ':0', { fresh: true })).status, 'stuck');
  writeFileSync(filePath, '{torn'); assert.equal(open().getTx(exit), undefined);
});

const config = (opts) => validateStuckConfig({ minAmount: 100n, maxAmount: 50000n, dailyIntakeCap: 40000n, totalStuckCap: 100000n, flatFee: 10n, ...opts });
const quote = (state, cfg, amount = 1001n, stuckClass = 'pool_exit', status = 'stuck') => quoteStuckNote({
  cfg: config(cfg), amount, outpoint: op(1), now: () => 86399, classification: { status, stuckClass },
  state: { trackedInventory: 100000n, stuckInventory: 0n, dailyIntake: 0n, ...state } });
test('class, post-fill step, clamps and payout are exact beyond Number precision', () => {
  for (const [k, bps] of [['long_history', 300], ['pool_exit', 500], ['other_unprovable', 700]]) {
    const q = quote({}, {}, 1001n, k);
    assert.deepEqual([q.discountBps, q.out], [bps, String(1001n * BigInt(10000 - bps) / 10000n - 10n)]);
    assert.match(q.nonce, /^[0-9a-f]{32}$/);
  }
  const a = 2n ** 54n + 1n, cap = a * 10n;
  assert.equal(quote({ trackedInventory: cap }, { maxAmount: a, dailyIntakeCap: cap, totalStuckCap: cap }, a).out, String(a * 95n / 100n - 10n));
  for (const [pending, bps] of [[0, 500], [1, 650]]) assert.equal(quote({ stuckInventory: 23999, pending }).discountBps, bps);
  for (const [k, bps] of [['minDiscountBps', 600], ['maxDiscountBps', 400]]) assert.equal(quote({}, { [k]: bps }).discountBps, bps);
});
test('invalid policies, caps and the 10% reserve fail closed', () => {
  for (const bad of [{ minDiscountBps: 0 }, { minDiscountBps: 2001 }, { maxDiscountBps: 10000 }, { minAmount: 12 }, { maxHops: 256 },
    { maxNodesFetched: 0 }, { timeBudgetMs: -1 }, { rateLimits: {} }, { dailyIntakeCap: -1 }, { totalStuckCap: -1 }, { flatFee: -1 },
    { steps: [[10000, -1]] }, { mode: 'none' }, { paused: 'false' }]) assert.throws(() => config(bad));
  for (const [status, code] of [['unknown', 'UNKNOWN_LINEAGE'], ['clean', 'CLEAN_NOTE_USE_NORMAL_FLOW']])
    assert.throws(() => quote({}, {}, 1001n, 'pool_exit', status), { code });
  for (const [cash, a] of [[100000, 18001], [200000, 20001]]) assert.throws(() => quote({ trackedInventory: cash }, {}, a), { code: 'EXCEEDS_SINGLE_NOTE_CAP' });
  assert.throws(() => quote({ stuckInventory: 98000, pending: 1000 }), { code: 'TOTAL_STUCK_CAP' });
  assert.throws(() => quote({ reservedOut: 89500 }), { code: 'TRACKED_RESERVE' });
});
test('nonce, outpoint, inclusive 120s expiry, serialized consumption and exact retry', async () => {
  let t = 86399;
  const l = makeQuoteLedger({ store: makeMemoryStore(), now: () => t }), a = await l.issue(quote()), b = await l.issue(quote());
  const take = (opts) => l.consume(a.id, { ...a, swapId: 'one', ...opts });
  for (const [args, code] of [[{ nonce: '' }, 'NONCE_MISMATCH'], [{ outpoint: op(2) }, 'OUTPOINT_MISMATCH']]) await assert.rejects(take(args), { code });
  t += 120;
  const [x, y] = await Promise.allSettled([take(), take({ swapId: 'two' })]);
  assert.equal(y.reason.code, 'QUOTE_ALREADY_USED');
  t++; assert.deepEqual(await take(), x.value);
  await assert.rejects(l.consume(b.id, { ...b, swapId: 'two' }), { code: 'QUOTE_EXPIRED' });
  await l.pruneExpired(); await assert.rejects(l.check(b.id, b), { code: 'UNKNOWN_QUOTE' });
});
test('pending and settled caps survive restart, UTC rollover, persistent refund and loss breaker', async () => {
  let t = 86399;
  const store = makeMemoryStore(), open = () => makeIntakeLedger({ store, now: () => t }), l = open();
  await l.reserve('one', quote());
  for (const phase of ['pending', 'done', 'done']) {
    await l.settle('one', phase);
    const state = await open().state(); assert.throws(() => quote(state, { dailyIntakeCap: 2000 }), { code: 'DAILY_INTAKE_CAP' });
  }
  t++;
  const s = await l.state();
  assert.deepEqual([s.dailyIntake, s.stuckInventory, s.recentFills.length], [0n, 1001n, 1]);
  for (const phase of ['refunded', 'lost']) {
    await l.reserve('two', quote());
    assert.ok(await l.settle('two', phase));
    const paused = await open().state();
    assert.equal(paused.pauseReason, 'swap_' + phase);
    assert.throws(() => quote(paused), { code: 'DESK_PAUSED' });
    await l.clearPause(); assert.equal((await l.state()).pauseReason, null);
  }
});
