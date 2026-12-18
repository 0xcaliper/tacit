import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request, Server } from 'node:http';
import { duplexPair } from 'node:stream';
import { json } from 'node:stream/consumers';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { deskClient } from '../dapp/btcswap-desk.js';
import { makeOwnNotes } from '../dapp/btcswap-notes.js';
import { makeBtcWallet } from '../dapp/bitcoin-taproot-wallet.js';
import { makeHttpServer } from '../fastbridge-lp/lib/http.mjs';
import { makeMemoryStore } from '../fastbridge-lp/lib/store.mjs';
import { reverseKeyOf, reverseOnly } from '../fastbridge-lp/lib/reverse.mjs';
import { makeQuoteLedger, makeIntakeLedger, validateStuckConfig } from '../btcswap-desk/lib/stuck-pricing.mjs';
import { validateRecycleConfig, makeStuckRecycler, buildRecycleTransfer } from '../btcswap-desk/lib/stuck-recycler.mjs';

// Exercise both HTTP parsers and rate limits without binding a port.
const client = (server) => deskClient({ base: 'http://localhost', async fetchImpl(url, init) {
  const [socket, peer] = duplexPair(); server.emit('connection', peer);
  const res = await new Promise((ok, fail) => request(url, { ...init, createConnection: () => socket }, ok).on('error', fail).end(init.body));
  return { ok: res.statusCode === 200, status: res.statusCode, json: () => json(res) };
} });

// Boot the shipped entry point in isolation, before the simulated wallet changes globals.
if (process.env.STUCK_TEST_BOOT) {
  let api;
  Server.prototype.listen = function (port, host) { assert.equal(host, process.env.STUCK_TEST_BOOT === 'v1' ? 'localhost' : '127.0.0.1'); api = client(this); };
  globalThis.fetch = async (u) => Response.json(String(u).includes('/reflection/live') ? { height: 100, liveTriples: [] } : []);
  await import('../btcswap-desk/server.mjs');
  const info = await api.info(), stats = await api.stuckStats(), paused = process.env.STUCK_TEST_BOOT === 'true';
  if (process.env.STUCK_TEST_BOOT === 'v1') assert.deepEqual([info.v, info.stuck, stats], [1, undefined, null]);
  else {
    assert.deepEqual([info.v, info.stuck.paused, stats.paused, stats.pauseReason, stats.recycle], [1, paused, paused, paused ? 'operator' : null, undefined]);
    writeFileSync('paused', ''); assert.equal((await api.stuckStats()).pauseReason, 'operator');
    rmSync('paused'); assert.equal((await api.stuckStats()).paused, paused);
  }
  process.exit(0);
}
test('server --dry-run boots paused from the example and observes the pause file live', (t) => {
  const cwd = mkdtempSync(tmpdir() + '/desk-'); t.after(() => rmSync(cwd, { recursive: true }));
  const c = JSON.parse(readFileSync(new URL('../btcswap-desk/config.example.json', import.meta.url)));
  for (const paused of [true, false, 'v1']) {
    const env = { STUCK_TEST_BOOT: String(paused), BTCSWAP_DESK_KEY: '11'.repeat(32), BTCSWAP_DESK_CONFIG: 'config.json' };
    writeFileSync(cwd + '/config.json', JSON.stringify({ ...c, dataDir: cwd, host: paused === 'v1' ? 'localhost' : undefined, stuck: paused === 'v1' ? undefined : paused ? c.stuck : { ...c.stuck, paused } }));
    execFileSync(process.execPath, [import.meta.filename, '--dry-run'], { cwd, env, timeout: 10000 });
  }
});

const interval = globalThis.setInterval; // Don't keep Node alive for browser price alerts.
globalThis.setInterval = (...args) => interval(...args).unref();
const { world, HELD } = await import('./lib/btcswap-world.mjs').finally(() => { globalThis.setInterval = interval; });
const { tacit, fetched } = await import('./lib/btc-sim.mjs');
const privateFields = /txid|outpoint|swapId|quoteId|nonce|address|pubkey|[a-f0-9]{64}/i;
const pausedError = { status: 503, code: 'DESK_PAUSED' };
function serve(burst = 10) {
  const w = world(), now = w.clock.now, control = { status: 'stuck' }, outpoint = w.holderNote.txid + ':0';
  const cfg = validateStuckConfig({ minAmount: 100n, maxAmount: 100000n, flatFee: 10n, totalStuckCap: 1000000n, dailyIntakeCap: 150000n });
  const quotes = makeMemoryStore(), intake = makeMemoryStore();
  const stuck = { cfg, isPaused: () => control.paused, intake: { classifyNote: () => ({ status: control.status, stuckClass: 'pool_exit' }) },
    quoteLedger: makeQuoteLedger({ now, store: quotes }), intakeLedger: makeIntakeLedger({ now, store: intake }) };
  w.desk = w.makeDesk(stuck);
  const api = client(makeHttpServer({ handle: w.desk.handle, limits: { default: [100, 60], stuckQuote: [burst, 60], offer: [6, 60] },
    kindOf: (_, p) => p === '/stuck/quote' ? 'stuckQuote' : /\/(offer|accept|nonce|sign)$/.test(p) ? 'offer' : 'default' }));
  Object.assign(w.deskApi, api);
  const quote = async (op = outpoint) => (await api.stuckQuote({ outpoint: op, amount: HELD })).quote;
  async function lock(q, capture = true) {
    let body;
    if (capture) w.deskApi.offer = w.deskApi.stuckAccept = (b) => { body = b; return { ok: false, retry: true }; };
    else w.deskApi.stuckAccept = async (b) => (control.accepted = await api.stuckAccept(b));
    const h = await w.holder.start({ asset: w.etch.asset, amount: HELD, notes: [w.holderNote], quote: q });
    await w.holder.step(h);
    if (capture) w.btc.mine(1, { advance: false });
    await w.holder.step(await w.h());
    return capture ? body : h;
  }
  return { w, control, api, outpoint, quote, lock, stuck, quotes, intake };
}
test('pause drains an accepted HTTP swap through key-path settlement and public stats stay aggregate', async () => {
  const { w, control, api, outpoint, quote, lock, stuck } = serve(), q = await quote(), h = await lock(q, false), held = String(HELD);
  await w.desk.tick(); assert.equal((await w.d()).phase, 'accepted');
  w.btc.mine(1, { advance: false });
  assert.deepEqual(control.accepted, { ok: true, swapId: h.id, phase: 'accepted', quoteId: q.id, expiresAt: q.expiresAt });
  assert.equal((await api.stuckStats()).inventory.pending, String(HELD));
  control.paused = true; await assert.rejects(quote(), pausedError);
  await w.run(async () => (await w.h()).phase === 'done' && (await w.d()).phase === 'done', 100);
  const d = await w.d(), notes = await makeOwnNotes({ btc: w.dBtc, tacit, asset: w.asset }).notes();
  assert.ok(d.stuck && d.settled && await w.noteOf((await w.h()).claim.txid, 0));
  assert.deepEqual([d.sessions[0].sec, notes.find((n) => n.txid === d.take.txid && n.vout === 0)?.amount], [null, HELD]);
  const s = await api.stuckStats(), [{ at, discountBps, stuckClass }] = s.recentFills;
  assert.deepEqual([s.paused, s.inventory.stuck, s.inventory.dailyIntake, s.inventory.pending, s.recycle], [true, held, held, '0', undefined]);
  assert.deepEqual(s.recentFills, [{ amount: held, at, discountBps, out: q.out, stuckClass }]);
  assert.doesNotMatch(JSON.stringify(s), privateFields);
  stuck.recycler = { stats: async () => ({ mode: 'dry', totalRecycled: held, inFlightCount: 0 }) };
  const after = await api.stuckStats();
  assert.deepEqual([after.inventory.stuck, after.inventory.dailyIntake, after.recycle], ['0', held, await stuck.recycler.stats()]);
  control.paused = false; assert.equal((await api.stuckQuote({ outpoint })).classification.status, 'stuck');
});
test('v1 and stuck routes enforce separate lineage checks, quote bursts leave stats available', async () => {
  const { w, api, lock, quote, control } = serve(3), b = await lock(await api.quote(HELD));
  for (const [status, code] of [['stuck', null], ['unknown', 'UNKNOWN_LINEAGE'], ['clean', 'CLEAN_NOTE_USE_NORMAL_FLOW']]) {
    control.status = status;
    if (code) await assert.rejects(quote(), { status: 422, code });
    if (status !== 'clean') await assert.rejects(api.offer(b), { status: 422, code: 'STUCK_NOTE_REJECTED_ON_NORMAL_FLOW' });
  }
  const { vin } = await w.dBtc.fetchTx(b.offer.lock.txid), saved = vin[1].witness;
  for (const witness of [vin[0].witness, ['00'.repeat(64) + '03']]) {
    vin[1].witness = witness;
    await assert.rejects(api.offer(b), { status: 422, code: 'STUCK_NOTE_REJECTED_ON_NORMAL_FLOW' });
  }
  vin[1].witness = saved;
  assert.ok((await api.offer(b)).ok);
  control.status = 'stuck'; assert.ok((await quote()).stuck);
  await assert.rejects(quote(), { status: 429 });
  assert.ok((await api.stuckStats()).ok);
});
test('pause, input substitution and lineage changes leave terms unused', async () => {
  const { control, api, quote, lock } = serve(), b = await lock(await quote()), other = await quote('ff'.repeat(32) + ':1');
  await assert.rejects(api.stuckAccept({ ...b, quoteId: other.id, nonce: other.nonce }), { status: 409, code: 'OUTPOINT_MISMATCH' });
  control.paused = true; await assert.rejects(api.stuckAccept(b), pausedError);
  Object.assign(control, { paused: false, status: 'unknown' });
  await assert.rejects(api.stuckAccept(b), { status: 409, code: 'LINEAGE_CHANGED' });
  control.status = 'stuck'; assert.ok((await api.stuckAccept(b)).ok);
});
test('concurrent exact retries reserve once, changed nonce, swap or terms fail', async () => {
  const { api, quote, lock, control } = serve(), b = await lock(await quote());
  const [a, retry] = await Promise.all([api.stuckAccept(b), api.stuckAccept(b)]);
  assert.deepEqual([a.ok, a.swapId, retry], [true, b.offer.swapId, a]);
  assert.equal((await api.stuckStats()).inventory.pending, String(HELD));
  await assert.rejects(api.stuckAccept({ ...b, nonce: '00'.repeat(16) }), { status: 409, code: 'NONCE_MISMATCH' });
  for (const change of [{ swapId: 'aa'.repeat(36) }, { out: '1' }])
    await assert.rejects(api.stuckAccept({ ...b, offer: { ...b.offer, ...change } }), { status: 409, code: 'QUOTE_ALREADY_USED' });
  control.paused = true; assert.deepEqual(await api.stuckAccept(b), a);
});
test('restart after consume, reserve or swap write replays the expired quote exactly once', async () => {
  for (const at of ['consume', 'reserve', 'swap']) {
    const { w, api, quote, lock, stuck, quotes, intake } = serve(), q = await quote(), b = await lock(q), now = w.clock.now;
    const store = at === 'consume' ? quotes : at === 'reserve' ? intake : w.deskStore, put = store.put;
    store.put = async (r) => { await put(r); throw Error('interrupted'); };
    await assert.rejects(api.stuckAccept(b), { status: 500 });
    store.put = put;
    const spent = await quotes.get(q.id);
    assert.deepEqual([spent.consumed, spent.pending.stuck, spent.pending.id], [true, true, b.offer.swapId]);
    w.clock.advance(121);
    const desk = w.makeDesk({ ...stuck, quoteLedger: makeQuoteLedger({ store: quotes, now }), intakeLedger: makeIntakeLedger({ store: intake, now }) });
    const retry = () => desk.handle({ method: 'POST', path: '/stuck/accept', body: b });
    assert.equal((await retry()).body.ok, true);
    assert.equal((await retry()).body.ok, true);
    assert.deepEqual(await w.deskStore.list(), [spent.pending]);
    assert.deepEqual([(await quotes.get(q.id)).pending, (await stuck.intakeLedger.state()).pending], [undefined, HELD]);
    w.btc.mine(288, { advance: false }); await desk.tick();
    assert.deepEqual([(await w.d()).phase, (await stuck.intakeLedger.state()).pending], ['aborted', 0n]);
  }
});
test('abandoned swap refunds, alerts and pauses intake', async () => {
  const { w, api, quote, lock } = serve(); await lock(await quote(), false);
  await w.run(async () => (await w.d())?.phase === 'offered', 100);
  w.holderOnline = false;
  await w.run(async () => (await w.d())?.phase === 'refunded');
  const s = await api.stuckStats();
  assert.deepEqual([s.paused, s.pauseReason, s.inventory.pending], [true, 'swap_refunded', '0']);
  assert.doesNotMatch(JSON.stringify(s), privateFields);
  assert.ok(w.alerts.some((a) => /auto-paused after refunded swap/.test(a.msg)));
  await assert.rejects(quote(), pausedError);
});

const cfg = validateRecycleConfig({ mode: 'on' }), amount = 1000000000n, at = 172800;
const note = { txid: 'ab'.repeat(32), vout: 0, height: 8, amount };
function fixture(changes = {}) {
  const store = makeMemoryStore(), logs = [], alerts = [];
  const input = { store, cfg, now: () => at, isPaused: () => false, inventory: { notes: () => [note], confirmed: () => false },
    reverseInventory: { notes: () => [{ amount: 3n }] }, estimateFeeSats: () => 100,
    tracking: (ns) => new Map(ns.map((n) => [n.txid + ':' + n.vout, 'untracked'])), intake: { classifyNote: () => ({ status: 'stuck' }) },
    log: (o) => logs.push(o), alert: (o) => alerts.push(o), sendToReverse: () => assert.fail('unexpected send'), ...changes };
  return { store, logs, alerts, open: () => makeStuckRecycler(input) };
}
test('strict recycler defaults, valid P2WPKH and reverse-only routing', async () => {
  assert.deepEqual(validateRecycleConfig(), { mode: 'off', reverseAddress: null, minNoteAmount: 500000000n, maxPerTx: 10000000000n,
    maxPerDay: 25000000000n, maxReverseBalance: 50000000000n, maxMinerFeeSats: 25000, cooldownSecs: 900 });
  const reverseAddress = makeBtcWallet({ priv: reverseKeyOf(new Uint8Array(32)), hrp: 'tb' }).prims.wallet.address();
  assert.equal(validateRecycleConfig({ reverseAddress }).reverseAddress, reverseAddress);
  for (const raw of [null, [], { mode: 'ON' }, { maxPerDay: '-1' }, { maxPerTx: '42' }, { maxPerDay: 12 }, { maxPerTx: '1e20' },
    { minNoteAmount: '0' }, { cooldownSecs: 0 }, { maxMinerFeeSats: 0.5 }, { reverseAddress: 'bad' }, { typo: true }]) assert.throws(() => validateRecycleConfig(raw), { code: 'INVALID_RECYCLE_CONFIG' });
  const handle = reverseOnly(async () => ({ status: 200, body: { available: '123' } })), post = async (path) => (await handle({ method: 'POST', path })).status;
  assert.deepEqual(await Promise.all(['/quote', '/reserve', '/offer'].map(post)), [503, 503, 200]);
  assert.deepEqual([(await handle({ path: '/info' })).body.available, (await handle({ path: '/reverse/info' })).body.available], ['0', '123']);
});
test('only confirmed untracked stuck notes within all limits qualify, dry mode logs the largest without reserving', async () => {
  const dry = { ...cfg, mode: 'dry' }, { maxPerDay, maxReverseBalance } = cfg;
  const skip = async (opts, why = 'no_eligible_note') => assert.equal((await fixture({ cfg: dry, ...opts }).open().step()).skip, why);
  await skip({ cfg: validateRecycleConfig() }, 'off');
  for (const isPaused of [() => true, async () => 'swap_refunded']) await skip({ isPaused }, 'paused');
  for (const state of ['tracked', 'new', 'bound', undefined]) await skip({ tracking: () => new Map([[note.txid + ':0', state]]) });
  for (const status of ['unknown', 'clean', undefined]) await skip({ intake: { classifyNote: () => ({ status }) } });
  for (const change of [{ height: 0 }, { amount: cfg.minNoteAmount - 1n }, { amount: cfg.maxPerTx + 1n }])
    await skip({ inventory: { notes: () => [{ ...note, ...change }] } });
  await skip({ estimateFeeSats: () => 25001 }, 'miner_fee_cap');
  const reverse = (room) => ({ notes: () => [{ amount: maxReverseBalance - room }] });
  for (const room of [0n, 1n]) await skip({ reverseInventory: reverse(room) }, room ? 'no_eligible_note' : 'reverse_balance_cap');
  const notes = [note, { ...note, vout: 1, amount: amount * 3n }, { ...note, vout: 2, amount: amount * 2n }];
  const f = fixture({ cfg: dry, inventory: { notes: () => notes } }), { plan } = await f.open().step();
  assert.deepEqual([plan.amount, f.logs[0].amount, await f.store.get('recycle')], [amount * 3n, String(amount * 3n), null]);
  let time = at - 1;
  const g = fixture({ cfg: dry, now: () => time, estimateFeeSats: () => 25000, reverseInventory: reverse(amount) });
  const record = { id: 'recycle', day: '1970-01-02', totalRecycled: String(maxPerDay), lastRecycleAt: at - 901, inFlight: {} };
  for (const [room, expected] of [[amount, 'dry'], [1n, 'no_eligible_note'], [0n, 'daily_cap']]) {
    await g.store.put({ ...record, dailyRecycled: String(maxPerDay - room) });
    const { did, skip } = await g.open().step();
    assert.equal(did ?? skip, expected);
  }
  time++;
  const next = await g.open().step(), stats = await g.open().stats();
  assert.deepEqual([next.did, stats.dailyRecycled, stats.totalRecycled], ['dry', '0', String(maxPerDay)]);
});
test('serialized recycle persists before broadcast, reopens at reverse key and books once across restarts', async () => {
  const w = world(), n = w.holderNote, key = n.txid + ':0', { asset, hBtc: btc } = w;
  const { prims } = makeBtcWallet({ priv: reverseKeyOf(btc.wallet.priv), hrp: 'tb' });
  const reverseInventory = makeOwnNotes({ btc: { ...btc, prims, wallet: prims.wallet, address: prims.wallet.address() }, tacit, asset, ttlMs: 0 });
  const f = fixture({ cfg: { ...cfg, minNoteAmount: 1n }, now: w.clock.now, reverseInventory,
    inventory: { notes: () => [n], confirmed: async (k, txid) => k === key && (await btc.status(txid)).confirmations > 0 },
    async sendToReverse(note, stage) {
      const pending = async () => (await f.store.get('recycle')).inFlight[key];
      assert.equal((await pending()).amount, String(n.amount));
      const opts = { btc, tacit, asset, recipientPub: prims.wallet.pub, note, satsUtxos: await btc.satsUtxos(), feeRate: 3 };
      assert.throws(() => buildRecycleTransfer({ ...opts, maxMinerFeeSats: 1 }), /cap/);
      const pair = buildRecycleTransfer({ ...opts, maxMinerFeeSats: cfg.maxMinerFeeSats });
      await stage(pair);
      assert.equal((await pending()).revealHex, pair.revealHex);
      await w.btc.broadcast(pair);
      return pair.revealTxid;
    } });
  const r = f.open(), [first, second] = await Promise.all([r.step(), r.step()]);
  assert.deepEqual([first.did, second.skip, (await f.open().step()).skip, (await r.stats()).totalRecycled], ['sent', 'in_flight', 'in_flight', '0']);
  w.btc.mine(1, { advance: false });
  assert.equal((await reverseInventory.notes()).find((x) => x.txid === first.txid).amount, n.amount);
  assert.equal((await f.open().step()).did, 'confirmed');
  w.clock.advance(899); assert.equal((await f.open().step()).skip, 'cooldown');
  const s = await r.stats();
  assert.deepEqual([s.inFlightCount, s.dailyRecycled, s.totalRecycled, w.btc.broadcasts.length, fetched], [0, String(n.amount), String(n.amount), 1, []]);
});
test('ambiguous broadcast alerts, retains its reservation and exposes totals only', async () => {
  const f = fixture({ sendToReverse: () => { throw new Error('timeout'); } }), r = f.open();
  await assert.rejects(r.step(), /timeout/);
  assert.deepEqual([f.alerts.length, (await f.open().step()).skip], [1, 'in_flight']);
  assert.deepEqual(await r.stats(), { mode: 'on', dailyRecycled: '0', maxPerDay: String(cfg.maxPerDay), totalRecycled: '0',
    reverseBalance: '3', maxReverseBalance: String(cfg.maxReverseBalance), inFlightCount: 1 });
});
