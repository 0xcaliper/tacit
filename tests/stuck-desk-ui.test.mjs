import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { makeBtcSwapHolder } from '../dapp/btcswap-holder.js';
import { bytesToHex } from '../dapp/vendor/tacit-deps.min.js';
import { makeMemoryStore } from '../fastbridge-lp/lib/store.mjs';
import { rankExitRoutes, quoteBestExit, executeBestExit, drainAutoBurnQueue } from '../dapp/stuck-bridge-router.js';

const hooks = registerHooks({ resolve(s, ctx, next) { return next(s.startsWith('/') ? new URL('../dapp' + s, import.meta.url).href : s, ctx); } });
const { DESK, openBtcSwap, resolveDeskUrl, checkStuckQuote, canSwapNote } = await import('../dapp/btcswap-page.js').finally(() => hooks.deregister());
const id = '12'.repeat(16), asset = '34'.repeat(32), txid = '56'.repeat(32), outpoint = txid + ':1', amount = 10000n;
const note = { txid, vout: 1, amount, confirmed: true, blinding: 1n }, notes = [1, 2].map((vout) => ({ ...note, vout, amount: 5000n }));
const expiresAt = Math.floor(Date.now() / 1000) + 600, outpoints = [outpoint, txid + ':2'];
const q = { id, quoteId: id, outpoint, asset, nonce: '78'.repeat(16), stuck: true, consumed: false, status: 'stuck', stuckClass: 'pool_exit',
  csvHolder: 288, deskPub: '02' + '9a'.repeat(32), amount: '10000', value: '10000', discountBps: 500, flatFee: '10', out: '9490', expiresAt, validUntil: expiresAt };
test('no default desk, explicit > query > saved, only HTTPS or loopback HTTP', () => {
  const storage = { getItem: () => 'https://example.invalid/desk/' }, search = '?desk=http://localhost:8788', override = 'http://127.0.0.1:8788';
  assert.deepEqual([DESK, resolveDeskUrl(), resolveDeskUrl({ storage }), resolveDeskUrl({ search, storage }), resolveDeskUrl({ override, search, storage })],
    [null, null, 'https://example.invalid/desk', 'http://localhost:8788', override]);
  for (const raw of ['javascript:void(0)', 'http://localhost.invalid', 'https://example.invalid/#', 'https://example.invalid/?a', 'https://a:b@localhost'])
    assert.equal(resolveDeskUrl({ override: raw, search, storage }), null);
});
test('check the exact quote and confirmed wallet input before locking', () => {
  checkStuckQuote(q, outpoint, amount, asset);
  assert.ok(canSwapNote(note));
  for (const change of [{ confirmed: false }, { stealth: true }, { form: 'old' }, { form: 'private' }, { reason: 'already bridging' }])
    assert.equal(canSwapNote({ ...note, ...change }), false);
  for (const change of [{ asset: '' }, { outpoint: '' }, { amount: '9' }, { out: '9491' }, { out: 9490 }, { discountBps: 0 }, { flatFee: '11' },
    { nonce: null }, { status: 'unknown' }, { csvHolder: 999 }, { consumed: true }, { expiresAt: 1, validUntil: 1 }])
    assert.throws(() => checkStuckQuote({ ...q, ...change }, outpoint, amount, asset));
});
test('expire only unsent locks, retry the same pair after an ambiguous send', async () => {
  const store = makeMemoryStore(), sent = [], btc = { broadcast: (pair) => sent.push(pair.revealTxid) };
  const holder = makeBtcSwapHolder({ now: () => 11, store, btc }), rec = { id, phase: 'built', lock: { txid }, stuckNonce: q.nonce, expiresAt: 10 };
  await store.put(rec);
  assert.deepEqual([(await holder.step(rec)).phase, await store.get(id), sent.length], ['cancelled', null, 0]);
  await store.put({ ...rec, attempted: true });
  assert.deepEqual([(await holder.step(rec)).phase, sent], ['broadcast', [txid]]);
});

const desk = { deskUrl: 'desk', stuckQuote: () => ({ quote: q }) }, down = () => { throw Error('offline'); };
const lp = (available, anyTac = true) => ({ terms: { anyTac, available } }), ps = [lp(amount), lp(5000n), lp(amount, false)];
const bid = (evmAmount, btcValue = amount) => ({ evmAmount, btcValue, btcAsset: asset, validUntil: expiresAt });
const single = { providers: () => ps, quoteAll: (providers) => ({ quotes: providers.map((provider) => ({ provider, quote: bid(9800n) })) }) };
const split = { ...single, sweepOffer: (providers, a, { only }) => {
  assert.deepEqual([providers, [...only]], [ps.slice(0, 2), outpoints]);
  return { ok: true, amount: a, receive: 9900n, legs: providers.map((provider, i) => ({ provider, quote: bid(4950n, 5000n), notes: [notes[i]] })) };
} };
const ask = (fast, opts) => quoteBestExit({ asset, amount, outpoint, outpoints, fast, desks: [desk], ...opts });
const store = makeMemoryStore();
const run = (route, autoBurn) => executeBestExit({ route, notes: route.outpoints.length > 1 ? notes : [note], autoBurn, fast: { start: (x) => x, startSweep: (x) => x },
  deskFor: (url) => ({ stuckAccept(n, quote, autoBurn) {
    assert.deepEqual([url, n, quote], [desk.deskUrl, note, q]);
    return store.put({ id, phase: 'offered', stuckNonce: quote.nonce, out: quote.out, autoBurn });
  } }) });
test('only anyTac providers compete, a funded split beats a valid single and a desk', async () => {
  const a = await ask(single, { outpoints: [outpoint] }), b = await ask(split);
  assert.deepEqual([a.best.quote.provider, ...a.eligible.map((x) => x.netEthOut)], [ps[0], 9800n, 9490n]);
  assert.deepEqual(await executeBestExit({ route: a, note, fast: { start: (x) => x } }), { quotes: [a.best.quote], only: [note] });
  assert.deepEqual(b.eligible.map((x) => x.netEthOut), [9900n, 9800n, 9490n]);
  assert.equal(await run(b), b.best.offer);
  for (const changed of [[note, notes[1]], [notes[0], { ...notes[1], amount: 4999n }]])
    await assert.rejects(executeBestExit({ route: b, notes: changed }), /No usable/);
  a.best.quote.quote.validUntil = 1;
  await assert.rejects(executeBestExit({ route: a, note }), /No usable/);
  for (const vout of [1, 3]) {
    b.best.offer.legs[1].notes = [{ ...note, vout }];
    await assert.rejects(run(b));
    assert.equal((await ask({ ...split, sweepOffer: () => b.best.offer })).best.kind, 'fast_single');
  }
  b.best.offer.receive = 1n;
  await assert.rejects(run(b), /changed/);
});
test('unreachable venues, expensive, invalid and stale quotes leave healthy routes intact', async () => {
  const other = { deskUrl: 'other', stuckQuote: () => ({ quote: { ...q, discountBps: 300, out: '9690' } }) };
  const r = await ask({ ...split, quoteAll: down, sweepOffer: down }, { desks: [desk, other, { stuckQuote: down }] });
  assert.deepEqual([r.errors.length, r.best.deskUrl, r.best.netEthOut], [3, 'other', 9690n]);
  for (const quote of [bid(0n), bid(9200n), { ...bid(9900n), validUntil: 1 }, { ...bid(9900n), highTake: true }]) {
    const x = await ask({ providers: () => [ps[0]], quoteAll: () => ({ quotes: [{ provider: ps[0], quote }], failed: [{ error: Error() }] }) });
    assert.deepEqual([x.errors.length, x.best.kind, x.best.haircutBps], [1, 'desk_autoburn', 510]);
  }
});
test('floor failures stay display-only, fractional bps round up and ties prefer speed', async () => {
  for (const opts of [{ minEthOut: 9801n }, { maxHaircutBps: 199 }]) {
    const r = await ask(single, { ...opts, outpoints: [outpoint] });
    assert.deepEqual([r.code, r.best, r.rejected.length, r.bestOverall.netEthOut], ['NO_ROUTE_ABOVE_FLOOR', null, 2, 9800n]);
    await assert.rejects(run(r), /No usable/);
  }
  const candidates = ['desk_autoburn', 'fast_sweep', 'fast_single'].map((kind, i) => ({ kind, netEthOut: '97999', etaSecs: 3 - i }));
  const r = rankExitRoutes({ amount: 100000n, candidates, maxHaircutBps: 200 });
  assert.deepEqual([r.ok, r.bestOverall.kind, r.bestOverall.haircutBps], [false, 'fast_single', 201]);
  assert.equal(rankExitRoutes({ amount: 10n ** 24n, candidates: [{ ...candidates[0], netEthOut: 10n ** 24n - 1n }] }).best.haircutBps, 1);
});
test('only explicit consent queues the exact payout, once across reloads', async () => {
  const r = await ask(null), claim = { txid, vout: 0, amount: q.out }, burns = [];
  const drain = () => drainAutoBurnQueue(store, (n) => burns.push(n));
  await run(r); assert.equal((await store.get(id)).autoBurn, false);
  await run(r, true);
  const rec = { ...await store.get(id), phase: 'done', claim, note: claim };
  for (const change of [{ autoBurn: false }, { phase: 'offered' }, { note: { ...claim, vout: 1 } }, { out: '1' }, {}]) {
    await store.put({ ...rec, ...change }); await drain();
    assert.deepEqual(burns, Object.keys(change).length ? [] : [claim]);
  }
  await drain(); assert.deepEqual(burns, [claim]);
});
test('reload a v1 lock without a URL, verify the desk before offering and refund offline at maturity', async () => {
  const interval = globalThis.setInterval;
  globalThis.setInterval = (...args) => interval(...args).unref();
  const { P: { wallet }, tacit, xonly } = await import('./lib/btc-sim.mjs').finally(() => { globalThis.setInterval = interval; });
  const pubHex = bytesToHex(wallet.pub), deskPub = '02' + bytesToHex(xonly(2n)), desk = 'https://desk.invalid';
  const calls = [], sent = [], ux = { cfg: {}, chainBindingHex: () => '' };
  let tip = 386, info = { asset, deskPub };
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/utxo')) return Response.json([{ txid: (sent.length ? 'ab' : 'cd').repeat(32), vout: 0, value: 100000, status: { confirmed: true } }]);
    if (path === '/fee-estimates') return Response.json({ 3: 2 });
    if (path === '/tx') return Response.json(sent.push(init.body));
    if (path.endsWith('/status')) return Response.json({ confirmed: true, block_height: 100 });
    if (path.endsWith('/outspend/0')) return Response.json({ spent: false });
    if (path === '/blocks/tip/height') return Response.json(tip);
    calls.push(url);
    return Response.json(path === '/info' ? info : { ok: true });
  };
  const open = (desk) => openBtcSwap({ T: { ...tacit, wallet }, priv: wallet.priv, pubHex, ux, desk, fetchImpl, bases: ['https://btc.invalid'], hrp: 'tb' });
  const reload = async (url) => { const s = open(url); await s.run(); return (await s.records())[0]; };
  const rec = await open(desk).start({ ...note, value: 546 }, { id, asset, deskPub, value: q.value, out: q.out });
  assert.equal(rec.phase, 'broadcast');
  assert.equal((await reload('https://other.invalid')).phase, 'offered');
  assert.deepEqual(calls.splice(0), [desk + '/offer']);
  delete rec.deskUrl;
  localStorage.setItem('tacit-btcswap-v1:mainnet:' + pubHex + ':' + rec.id, JSON.stringify(rec));
  for (info of [{ asset, deskPub: pubHex }, { asset: txid, deskPub }, { asset, deskPub }]) {
    await reload(desk);
    assert.deepEqual(calls.splice(0), info.asset === asset && info.deskPub === deskPub ? [desk + '/info', desk + '/offer'] : [desk + '/info']);
  }
  assert.equal((await reload()).phase, 'offered');
  tip++;
  assert.equal((await reload()).phase, 'refund-wait');
  const done = await reload();
  assert.equal(done.phase, 'refunded', done.lastError);
  assert.deepEqual(sent, [rec.lock.commitHex, rec.lock.revealHex, done.refund.commitHex, done.refund.revealHex]);
  assert.deepEqual(calls, []);
});
