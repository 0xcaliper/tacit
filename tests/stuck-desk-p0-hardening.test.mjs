// Regression tests for the 5 P0 protocol & desk hardening fixes:
//   1. fastbridge-lp/lib/http.mjs: trustedProxies guard preventing X-Forwarded-For rate-limit spoofing
//   2. fastbridge-lp/lib/store.mjs + dapp/btcswap-desk.js: plaintext MuSig2 `sec` purge on .bak & strict:true resilience
//   3. dapp/btcswap-desk.js: holder CSV safety margin re-verification in signable()/sign() & bounded locked timeout
//   4. btcswap-desk/lib/stuck-recycler.mjs: preflight inFlight rollback & refunded desk lock inclusion/accounting
//   5. btcswap-desk/lib/stuck-intake.mjs + dapp/btcswap-notes.js: axfer 0x26/0x3c exemption, vin[1..] 0x6d scan,
//      0x6c shield classification, async debounced cache persistence, and t[2] asset filter.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { json } from 'node:stream/consumers';

import { clientOf, clientRule, DEFAULT_TRUSTED_PROXIES, makeHttpServer } from '../fastbridge-lp/lib/http.mjs';
import { makeFileStore, makeMemoryStore } from '../fastbridge-lp/lib/store.mjs';
import { makeBtcWallet } from '../dapp/bitcoin-taproot-wallet.js';
import { makeBurnDepositKit } from '../dapp/burn-deposit-bitcoin.js';
import { makeBtcShieldedPool } from '../dapp/btc-shielded-pool.js';
import { makeReflectionTracking } from '../dapp/btcswap-notes.js';
import * as S from '../dapp/btcswap.js';
import { makeLineageCache, makeStuckIntake } from '../btcswap-desk/lib/stuck-intake.mjs';
import { makeIntakeLedger, makeQuoteLedger, validateStuckConfig } from '../btcswap-desk/lib/stuck-pricing.mjs';
import { buildRecycleTransfer, makeStuckRecycler, recyclableNotes, validateRecycleConfig } from '../btcswap-desk/lib/stuck-recycler.mjs';
import { reverseKeyOf } from '../fastbridge-lp/lib/reverse.mjs';
import { keccak_256, secp, sha256 } from '../dapp/vendor/tacit-deps.min.js';

const interval = globalThis.setInterval;
globalThis.setInterval = (...args) => interval(...args).unref();
const { world, HELD } = await import('./lib/btcswap-world.mjs').finally(() => { globalThis.setInterval = interval; });
const { tacit } = await import('./lib/btc-sim.mjs');

const { computeTxidInternal } = makeBurnDepositKit({ secp, sha256, keccak256: keccak_256 });
const pool = makeBtcShieldedPool({ secp, keccak256: keccak_256, sha256 });
const rev = (h) => String(h).replace(/^0x/, '').match(/../g).reverse().join('');
const fixture = (name) => JSON.parse(readFileSync(new URL('./fixtures/' + name + '.json', import.meta.url)));

// ── P0-1: Rate-Limit XFF Spoof Fix ──

test('P0-1: trustProxy ignores X-Forwarded-For from untrusted socket peers and enforces rate limits by socket IP', async () => {
  assert.deepEqual([...DEFAULT_TRUSTED_PROXIES], ['127.0.0.1', '::1', '::ffff:127.0.0.1']);
  const rule = clientRule({ trustProxy: true });
  // Direct internet peer spoofing XFF (including Cloudflare edge hop) is ignored
  const spoofed = (xff, remoteAddress = '203.0.113.55') => ({ socket: { remoteAddress }, headers: { 'x-forwarded-for': xff } });
  assert.equal(clientOf(spoofed('1.2.3.4, 104.23.160.162'), rule), '203.0.113.55');
  assert.equal(clientOf(spoofed('5.6.7.8, 172.71.81.243'), rule), '203.0.113.55');
  // Loopback peers are trusted by default
  assert.equal(clientOf(spoofed('198.51.100.7, 104.23.160.162', '127.0.0.1'), rule), '198.51.100.7');
  assert.equal(clientOf(spoofed('198.51.100.7, 104.23.160.162', '::ffff:127.0.0.1'), rule), '198.51.100.7');
  assert.equal(clientOf(spoofed('198.51.100.7, 104.23.160.162', '::1'), rule), '198.51.100.7');
  // Custom CIDR trustedProxies
  const cidrRule = clientRule({ trustProxy: true, trustedProxies: ['10.20.0.0/16'] });
  assert.equal(clientOf(spoofed('198.51.100.9, 104.23.160.162', '10.20.5.7'), cidrRule), '198.51.100.9');
  assert.equal(clientOf(spoofed('198.51.100.9, 104.23.160.162', '10.21.0.1'), cidrRule), '10.21.0.1');
  assert.equal(clientOf(spoofed('198.51.100.9, 104.23.160.162', '127.0.0.1'), cidrRule), '127.0.0.1');
  // Explicit '*' opt-in trusts any peer
  const anyRule = clientRule({ trustProxy: true, trustedProxies: ['*'] });
  assert.equal(clientOf(spoofed('198.51.100.12, 104.23.160.162', '203.0.113.55'), anyRule), '198.51.100.12');
  // Invalid trustedProxies entry throws
  assert.throws(() => clientRule({ trustProxy: true, trustedProxies: ['not-an-ip'] }), /trustedProxies/);

  // End-to-end makeHttpServer rate-limit test with simulated untrusted remoteAddress
  const server = makeHttpServer({
    handle: async ({ client }) => ({ status: 200, body: { client } }),
    trustProxy: true,
    limits: { default: [2, 3600], offer: [2, 3600] },
  });
  const send = async (remoteAddress, xff) => {
    const [socket, peer] = duplexPair();
    Object.defineProperty(peer, 'remoteAddress', { value: remoteAddress, configurable: true });
    server.emit('connection', peer);
    const res = await new Promise((ok, fail) =>
      request('http://localhost/info', { method: 'GET', headers: { 'x-forwarded-for': xff }, createConnection: () => socket }, ok).on('error', fail).end());
    return { status: res.statusCode, body: await json(res) };
  };
  const r1 = await send('198.51.100.99', '1.1.1.1, 104.23.160.162');
  const r2 = await send('198.51.100.99', '2.2.2.2, 104.23.160.162');
  const r3 = await send('198.51.100.99', '3.3.3.3, 104.23.160.162');
  assert.deepEqual([r1.status, r2.status, r3.status], [200, 200, 429], 'attacker rotating XFF from untrusted peer still hits 429');
  assert.equal(r1.body.client, '198.51.100.99');
});

// ── P0-2: Plaintext `sec` Leak in .json.bak & strict:true Load Resilience ──

test('P0-2: store purges .json.bak when wiping sec, desk leaves zero plaintext sec on disk, and strict:true survives corrupt/orphan .bak', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'store-p0-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const st = makeFileStore(dir, { strict: true });
  const secretHex = 'de'.repeat(64);
  await st.put({ id: 'swap1', sessions: [{ msg: 'aa'.repeat(32), sec: secretHex }] });
  // Updating without sec automatically wipes & removes .bak (even without explicit purgeBackup)
  await st.put({ id: 'swap1', sessions: [{ msg: 'aa'.repeat(32), sec: null, deskPsig: 'bb'.repeat(32) }] });
  assert.equal(existsSync(join(dir, 'swap1.json.bak')), false, '.json.bak must not linger after sec wipe');
  for (const f of readdirSync(dir)) {
    assert.ok(!readFileSync(join(dir, f), 'utf8').includes(secretHex), `plaintext sec leaked in ${f}`);
  }

  // Explicit purgeBackup removes .bak on arbitrary record
  await st.put({ id: 'rec2', n: 1 });
  await st.put({ id: 'rec2', n: 2 });
  assert.equal(existsSync(join(dir, 'rec2.json.bak')), true);
  await st.put({ id: 'rec2', n: 3 }, { purgeBackup: true });
  assert.equal(existsSync(join(dir, 'rec2.json.bak')), false);

  // strict: true resilience when primary .json is valid and .json.bak is corrupted or orphaned
  await st.put({ id: 'okrec', n: 10 });
  writeFileSync(join(dir, 'okrec.json.bak'), '{corrupt-backup');
  writeFileSync(join(dir, 'orphan.json.bak'), '{corrupt-orphan');
  assert.deepEqual(await st.get('okrec'), { id: 'okrec', n: 10 });
  const listed = await st.list();
  assert.ok(listed.some((r) => r.id === 'okrec' && r.n === 10), 'list() succeeds despite corrupt/orphan .bak');

  // Fallback to valid .bak when primary is corrupt or missing
  await st.put({ id: 'fb', n: 1 });
  await st.put({ id: 'fb', n: 2 });
  writeFileSync(join(dir, 'fb.json'), '{torn');
  assert.deepEqual(await st.get('fb'), { id: 'fb', n: 1 }, 'falls back to valid .bak when primary is corrupt');
  rmSync(join(dir, 'fb.json'));
  assert.deepEqual(await st.get('fb'), { id: 'fb', n: 1 }, 'falls back to valid .bak when primary is missing');

  // strict: true throws cleanly when primary is corrupt AND .bak is corrupt or missing
  writeFileSync(join(dir, 'bad1.json'), '{torn');
  await assert.rejects(() => st.get('bad1'), SyntaxError);
  writeFileSync(join(dir, 'bad2.json'), '{torn');
  writeFileSync(join(dir, 'bad2.json.bak'), '{also-torn');
  await assert.rejects(() => st.get('bad2'), SyntaxError);
  await st.del('bad1');
  await st.del('bad2');

  // End-to-end desk swap over strict file store leaves zero plaintext sec on disk after /sign
  const swapDir = mkdtempSync(join(tmpdir(), 'desk-sec-'));
  t.after(() => rmSync(swapDir, { recursive: true, force: true }));
  const w = world();
  w.deskStore = makeFileStore(swapDir, { strict: true });
  w.desk = w.makeDesk();
  await w.start();
  await w.run(async () => (await w.d())?.sessions?.[0]?.deskPsig, 200);
  const d = await w.d();
  assert.equal(d.sessions[0].sec, null);
  assert.equal(existsSync(join(swapDir, d.id + '.json.bak')), false, 'desk sign() purged .json.bak');
  const raw = readFileSync(join(swapDir, d.id + '.json'), 'utf8');
  assert.match(raw, /"sec":null/);
  assert.doesNotMatch(raw, /"sec":"[0-9a-f]+"/i);
});

// ── P0-3: Late Lock Confirmation Breaking Holder CSV Margin & Bounded `locked` Timeout ──

test('P0-3a: late desk lock confirmation breaking holder CSV margin is refused in signable()/sign() and safely refunded', async () => {
  const w = world({ desk: { lockWaitSecs: 365 * 86400 } });
  await w.start();
  // Let holder lock confirm and desk broadcast its lock (enter phase 'locked')
  let deskLockTxid = null;
  w.btc.holdBack = (txid) => {
    // Hold back ONLY the desk's lock reveal tx once desk creates it
    return deskLockTxid !== null && txid === deskLockTxid;
  };
  await w.run(async () => {
    const d = await w.d();
    if (d?.phase === 'locking' || d?.phase === 'locked') deskLockTxid = d.lock.txid;
    return d?.phase === 'locked';
  }, 100);
  const lockedRec = await w.d();
  const holderHeight = lockedRec.holderLockHeight;
  assert.ok(Number.isInteger(holderHeight) && holderHeight > 0);
  // Advance chain by 130 blocks while desk lock is stuck unconfirmed:
  // holderRefundAt = holderHeight + 287; deskRefundAt would be (holderHeight + 130+) + 143 = holderHeight + 273+
  // leaving < 24 blocks (takeMarginBlocks) margin!
  w.btc.mine(130, { advance: false });
  // Release holdBack so desk lock confirms LATE
  w.btc.holdBack = null;
  w.btc.mine(1, { advance: false });
  await w.desk.tick();
  const offered = await w.d();
  assert.equal(offered.phase, 'offered');
  assert.equal(offered.deskOffer, null, 'late desk lock does not advertise a claimable deskOffer');
  assert.ok(w.alerts.some((a) => /confirmed too late/.test(a.msg)));

  // Even if holder sends authenticated /nonce or /sign directly, desk MUST refuse with 409
  const msg = '11'.repeat(32), pubnonce = '02'.repeat(33) + '03'.repeat(33);
  const nonceBody = { msg, pubnonce };
  const nonceAuth = S.signRequest(w.hW.prims.wallet.priv, offered.id, 'nonce', nonceBody);
  const nr = await w.desk.handle({ method: 'POST', path: `/swap/${offered.id}/nonce`, body: { ...nonceBody, auth: nonceAuth } });
  assert.equal(nr.status, 409, 'nonce refused when holder CSV margin is breached');

  // Even if a session already existed in offered before margin broke (e.g. holder lock was spent), /sign refuses with 409
  offered.sessions.push({ msg, holderNonce: pubnonce, deskNonce: pubnonce, sec: '22'.repeat(64) });
  await w.deskStore.put(offered);
  const signBody = { pubnonce, psig: '33'.repeat(32) };
  const signAuth = S.signRequest(w.hW.prims.wallet.priv, offered.id, 'sign', signBody);
  const sr = await w.desk.handle({ method: 'POST', path: `/swap/${offered.id}/sign`, body: { ...signBody, auth: signAuth } });
  assert.equal(sr.status, 409, 'sign refused when holder CSV margin is breached');

  // Desk waits out its own csvDesk and safely refunds without ever signing
  w.holderOnline = false;
  await w.run(async () => (await w.d())?.phase === 'refunded', 2000);
  assert.equal((await w.d()).phase, 'refunded');
});

test('P0-3b: bounded locked timeout stops rebroadcasting and aborts evicted stalled desk locks', async () => {
  const w = world({ desk: { lockWaitSecs: 3600 } });
  await w.start();
  let deskLockTxid = null;
  w.btc.holdBack = (txid) => deskLockTxid !== null && txid === deskLockTxid;
  await w.run(async () => {
    const d = await w.d();
    if (d?.phase === 'locking' || d?.phase === 'locked') deskLockTxid = d.lock.txid;
    return d?.phase === 'locked';
  }, 100);

  // Advance past lockWaitSecs while tx is still in mempool: desk marks lockStalled and stops rebroadcasting
  w.clock.advance(3601);
  const beforeBroadcasts = w.btc.broadcasts.length;
  await w.desk.tick();
  const stalled = await w.d();
  assert.equal(stalled.phase, 'locked');
  assert.equal(stalled.lockStalled, true);
  assert.equal(w.btc.broadcasts.length, beforeBroadcasts);

  // Once evicted from mempool, desk aborts cleanly and frees its tracked note inputs
  w.btc.txs.delete(deskLockTxid);
  for (const [k, v] of [...w.btc.spends]) if (v === deskLockTxid) w.btc.spends.delete(k);
  await w.desk.tick();
  assert.equal((await w.d()).phase, 'aborted');
  assert.equal(await w.desk.available(), w.deskNote.amount, 'tracked note released after aborted stalled lock');
});

// ── P0-4: Recycler Preflight Rollback & Refunded Desk Locks ──

test('P0-4a: transient preflight/fee/RPC errors roll back inFlight instead of permanently wedging recycler', async () => {
  const cfg = validateRecycleConfig({ mode: 'on', minNoteAmount: '1' });
  const store = makeMemoryStore();
  const note = { txid: 'ab'.repeat(32), vout: 0, height: 8, amount: 1000n, value: 546 };
  const alerts = [];
  let failPreflight = true;
  const recycler = makeStuckRecycler({
    store, cfg, now: () => 200000, isPaused: () => false,
    inventory: { notes: () => [note], confirmed: () => false },
    reverseInventory: { notes: () => [] },
    estimateFeeSats: () => 500,
    tracking: () => new Map([[note.txid + ':0', 'untracked']]),
    intake: { classifyNote: () => ({ status: 'stuck' }) },
    alert: (a) => alerts.push(a),
    async preflight() {
      if (failPreflight) throw new Error('temporary RPC timeout');
      return { revealTxid: 'cd'.repeat(32), commitTxid: 'ef'.repeat(32), commitHex: '00', revealHex: '01' };
    },
    async sendToReverse(_n, stage, pair) {
      await stage(pair);
      return pair.revealTxid;
    },
  });

  await assert.rejects(() => recycler.step(), /temporary RPC timeout/);
  assert.equal((await recycler.stats()).inFlightCount, 0, 'preflight failure must not leave inFlight wedged');
  assert.equal(alerts.length, 0, 'preflight failure must not trigger halt alert');
  failPreflight = false;
  const sent = await recycler.step();
  assert.equal(sent.did, 'sent');
  assert.equal((await recycler.stats()).inFlightCount, 1);

  // Also verify buildRecycleTransfer fee-cap error inside sendToReverse before stage() rolls back inFlight
  const w = world();
  const n = w.holderNote, key = n.txid + ':0';
  const { prims } = makeBtcWallet({ priv: reverseKeyOf(w.hBtc.wallet.priv), hrp: 'tb' });
  const store2 = makeMemoryStore(), alerts2 = [];
  let maxFee = 1;
  const recycler2 = makeStuckRecycler({
    store: store2, cfg, now: w.clock.now, isPaused: () => false,
    inventory: { notes: () => [n], confirmed: () => false },
    reverseInventory: { notes: () => [] },
    estimateFeeSats: () => 500,
    tracking: () => new Map([[key, 'untracked']]),
    intake: { classifyNote: () => ({ status: 'stuck' }) },
    alert: (a) => alerts2.push(a),
    async sendToReverse(target, stage) {
      const pair = buildRecycleTransfer({
        btc: w.hBtc, tacit, asset: w.asset, recipientPub: prims.wallet.pub, note: target,
        satsUtxos: await w.hBtc.satsUtxos(), feeRate: 3, maxMinerFeeSats: maxFee,
      });
      await stage(pair);
      return pair.revealTxid;
    },
  });
  await assert.rejects(() => recycler2.step(), /fee cap/);
  assert.equal((await recycler2.stats()).inFlightCount, 0, 'pre-stage buildRecycleTransfer error rolls back inFlight');
  assert.equal(alerts2.length, 0);
  maxFee = 25000;
  const ok = await recycler2.step();
  assert.equal(ok.did, 'sent');
});

test('P0-4b: recyclableNotes includes refunded desk locks without double-spend and preserves intakeState accounting', async () => {
  const takeTx = '11'.repeat(32), refundTx = '22'.repeat(32), openTx = '33'.repeat(32);
  const swaps = [
    { phase: 'done', stuck: true, settled: true, take: { txid: takeTx } },
    { phase: 'refunded', stuck: true, settled: true, refund: { txid: refundTx } },
    { phase: 'offered', stuck: false, noteInputs: [{ txid: refundTx, vout: 1 }, { txid: openTx, vout: 0 }] },
    { phase: 'refunded', stuck: false, refund: { txid: openTx } },
  ];
  const own = [
    { txid: takeTx, vout: 0, height: 10, amount: 5000n },
    { txid: takeTx, vout: 1, height: 10, amount: 500n }, // non-zero vout ignored
    { txid: refundTx, vout: 0, height: 12, amount: 4700n },
    { txid: refundTx, vout: 0, height: 12, amount: 4700n }, // duplicate deduplicated
    { txid: openTx, vout: 0, height: 14, amount: 3000n }, // held by open swap -> excluded!
  ];
  const eligible = recyclableNotes(swaps, own);
  assert.deepEqual(
    eligible.map((n) => [n.txid, n.recycleSource]),
    [[takeTx, 'take'], [refundTx, 'refund']],
  );

  // Confirm recycling a refunded desk lock updates refundRecycled and never makes desk stuckInventory negative
  const store = makeMemoryStore();
  const cfg = validateRecycleConfig({ mode: 'on', minNoteAmount: '1' });
  let confirmed = false;
  const refundNote = { txid: refundTx, vout: 0, height: 12, amount: 4700n };
  const recycler = makeStuckRecycler({
    store, cfg, now: () => 200000, isPaused: () => false,
    inventory: { notes: () => [{ ...refundNote, recycleSource: 'refund' }], confirmed: () => confirmed },
    reverseInventory: { notes: () => [] },
    estimateFeeSats: () => 500,
    tracking: () => new Map([[refundTx + ':0', 'untracked']]),
    intake: { classifyNote: () => ({ status: 'stuck' }) },
    async sendToReverse(_n, stage) {
      const pair = { revealTxid: '44'.repeat(32), commitTxid: '55'.repeat(32), commitHex: '00', revealHex: '01' };
      await stage(pair);
      return pair.revealTxid;
    },
  });
  assert.equal((await recycler.step()).did, 'sent');
  confirmed = true;
  assert.equal((await recycler.step()).did, 'confirmed');
  const rs = await recycler.stats();
  assert.deepEqual([rs.totalRecycled, rs.dailyRecycled, rs.refundRecycled], ['4700', '4700', '4700']);

  // Verify desk /stuck/stats with zero intake stuckInventory and 4700 refundRecycled does NOT throw
  const w = world();
  const stuckCfg = validateStuckConfig({ minAmount: 100n, maxAmount: 100000n, flatFee: 10n });
  const desk = w.makeDesk({
    cfg: stuckCfg,
    isPaused: () => false,
    intake: { classifyNote: () => ({ status: 'stuck', stuckClass: 'pool_exit' }) },
    quoteLedger: makeQuoteLedger({ store: makeMemoryStore(), now: w.clock.now }),
    intakeLedger: makeIntakeLedger({ store: makeMemoryStore(), now: w.clock.now }),
    recycler,
  });
  const statsRes = await desk.handle({ method: 'GET', path: '/stuck/stats' });
  assert.equal(statsRes.status, 200);
  assert.equal(statsRes.body.inventory.stuck, '0');
  assert.equal(statsRes.body.recycle.refundRecycled, '4700');
});

// ── P0-5: Lineage Classification, Async Cache Persistence, & t[2] Asset Filter ──

function buildRawSegwitTx({ inputs, outputs, witnesses }) {
  const parts = [];
  const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0, 0); return b; };
  const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v), 0); return b; };
  const vi = (n) => n < 0xfd ? Buffer.of(n) : Buffer.of(0xfd, n & 0xff, n >> 8);
  parts.push(u32(2), Buffer.of(0x00, 0x01), vi(inputs.length));
  for (const i of inputs) parts.push(Buffer.from(rev(i.txid), 'hex'), u32(i.vout), Buffer.of(0), u32(0xfffffffd));
  parts.push(vi(outputs.length));
  for (const o of outputs) { const spk = Buffer.from(o.spk, 'hex'); parts.push(u64(o.value), vi(spk.length), spk); }
  for (const w of witnesses) {
    parts.push(vi(w.length));
    for (const item of w) { const b = Buffer.from(item, 'hex'); parts.push(vi(b.length), b); }
  }
  parts.push(u32(0));
  return Buffer.concat(parts).toString('hex');
}

function encodeEnvelopeTapScript(payloadBytes) {
  const frame = Buffer.concat([Buffer.from([0x54, 0x41, 0x43, 0x49, 0x54, 0x01]), Buffer.from(payloadBytes)]);
  const chunks = [Buffer.of(32), Buffer.alloc(32, 0x02), Buffer.of(0xac, 0x00, 0x63)];
  for (let off = 0; off < frame.length; off += 520) {
    const slice = frame.subarray(off, Math.min(frame.length, off + 520));
    if (slice.length <= 75) chunks.push(Buffer.of(slice.length), slice);
    else if (slice.length <= 0xff) chunks.push(Buffer.of(0x4c, slice.length), slice);
    else chunks.push(Buffer.of(0x4d, slice.length & 0xff, slice.length >> 8), slice);
  }
  chunks.push(Buffer.of(0x68));
  return Buffer.concat(chunks).toString('hex');
}

test('P0-5a/b/c: axfer 0x26/0x3c traces clean, vin[1..] 0x6d pool exit is detected, and 0x6c shield is not mislabeled pool_exit', async () => {
  const fix = { ...fixture('burndep-listing-purchase-2026-10-16'), ...fixture('pool-exit-tx-2026-11-07') };
  const idOf = (p) => Object.keys(fix).find((k) => k.startsWith(p));
  const purchaseId = idOf('c654'), leafId = idOf('5782'), exitId = idOf('fbcd');

  // 5A: 0x26 axfer traces clean (exempt from SINGLE bind check per reflect.rs)
  const intakeA = makeStuckIntake({
    fetchTx: (k) => ({ ...JSON.parse(fix[k].json), confirmations: 9 }),
    fetchTxHex: (k) => fix[k].hex,
    c0Outpoints: [leafId + ':0'],
  });
  const res26 = await intakeA.classifyNote(purchaseId + ':0');
  assert.deepEqual(res26, { status: 'clean', reason: 'traced_to_etch', hopsTraced: 2 });

  // 5A also: 0x3c (T_AXFER_BPP) with non-ALL maker witness traces clean
  const ax3cHex = fix[purchaseId].hex.replace('4d080226', '4d08023c');
  assert.notEqual(ax3cHex, fix[purchaseId].hex);
  const ax3cId = rev(computeTxidInternal(ax3cHex).slice(2));
  const intake3c = makeStuckIntake({
    fetchTx: (k) => k === ax3cId ? { hex: ax3cHex, confirmations: 9 } : { ...JSON.parse(fix[k].json), confirmations: 9 },
    fetchTxHex: (k) => k === ax3cId ? ax3cHex : fix[k].hex,
    c0Outpoints: [leafId + ':0'],
  });
  const res3c = await intake3c.classifyNote(ax3cId + ':0');
  assert.deepEqual(res3c, { status: 'clean', reason: 'traced_to_etch', hopsTraced: 2 });

  // 5B: 0x6d pool exit placed on vin[1] (with plain funding on vin[0]) is detected as stuck pool_exit
  const realExitJson = JSON.parse(fix[exitId].json);
  const exitWitness = realExitJson.vin[0].witness; // real mainnet 0x6d witness [sig, script, controlBlock]
  const vin1ExitHex = buildRawSegwitTx({
    inputs: [{ txid: 'aa'.repeat(32), vout: 0 }, { txid: 'bb'.repeat(32), vout: 0 }],
    outputs: [{ value: 546, spk: realExitJson.vout[0].scriptpubkey }, { value: 1000, spk: realExitJson.vout[0].scriptpubkey }],
    witnesses: [['300602010102010101', '02' + '11'.repeat(32)], exitWitness],
  });
  const vin1ExitId = rev(computeTxidInternal(vin1ExitHex).slice(2));
  const intakeB = makeStuckIntake({
    fetchTx: (k) => k === vin1ExitId ? { hex: vin1ExitHex, confirmations: 9 } : null,
    c0Outpoints: [leafId + ':0'],
  });
  const resVin1 = await intakeB.classifyNote(vin1ExitId + ':0');
  assert.equal(resVin1.status, 'stuck');
  assert.equal(resVin1.stuckClass, 'pool_exit');
  assert.equal(resVin1.exitTxid, vin1ExitId);
  // Non-exit vout (vout:1) on the same 0x6d tx MUST NOT be classified as stuck
  assert.equal((await intakeB.classifyNote(vin1ExitId + ':1')).status, 'unknown');

  // 5C: 0x6c (T_BTC_SHIELD) MUST NOT be mislabeled as pool_exit or skip vout checks
  const TAC_ASSET = 'f0bbe868af10c6c67652a99709bf32048d1aa7194efe3e9a1ef1bde43f94762b';
  const shieldWallet = pool.walletFromSeed(new Uint8Array(32).fill(7), 'mainnet');
  const cIn = secp.ProjectivePoint.BASE.multiply(3n); // dummy commitment with v=0, r=3
  const cAff = cIn.toAffine();
  const builtShield = pool.buildShieldEnvelope({
    asset: '0x' + TAC_ASSET,
    inputs: [{
      txid: 'cc'.repeat(32), vout: 0, value: 0n, blinding: 3n,
      Cx: '0x' + cAff.x.toString(16).padStart(64, '0'),
      Cy: '0x' + cAff.y.toString(16).padStart(64, '0'),
    }],
    recipientAddress: shieldWallet.addressString,
    network: 'mainnet',
    rPool: 9n,
  });
  const shieldEnvBytes = pool.assembleShield(builtShield, new Uint8Array(64));
  const shieldTxHex = buildRawSegwitTx({
    inputs: [{ txid: 'dd'.repeat(32), vout: 0 }],
    outputs: [{ value: 546, spk: '0014' + '22'.repeat(20) }],
    witnesses: [['00'.repeat(64), encodeEnvelopeTapScript(shieldEnvBytes), 'c0' + '33'.repeat(32)]],
  });
  const shieldTxId = rev(computeTxidInternal(shieldTxHex).slice(2));
  const intakeC = makeStuckIntake({
    fetchTx: (k) => k === shieldTxId ? { hex: shieldTxHex, confirmations: 9 } : null,
    c0Outpoints: [leafId + ':0'],
    asset: TAC_ASSET,
  });
  const resShield = await intakeC.classifyNote(shieldTxId + ':0');
  assert.equal(resShield.status, 'unknown', '0x6c shield has no transparent outputs and must never be classified as pool_exit');
  assert.notEqual(resShield.stuckClass, 'pool_exit');
});

test('P0-5d: makeLineageCache avoids sync writeFileSync DoS and persists atomically via async debounce/flush', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lineage-async-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filePath = join(dir, 'cache.json');
  // Verify stuck-intake.mjs does not use synchronous writeFileSync
  const src = readFileSync(new URL('../btcswap-desk/lib/stuck-intake.mjs', import.meta.url), 'utf8');
  assert.ok(!src.includes('writeFileSync'), 'stuck-intake.mjs must not call writeFileSync');

  const cache = makeLineageCache({ filePath, persistDebounceMs: 50 });
  for (let i = 0; i < 100; i++) {
    cache.setVerdict('k' + i, { status: 'stuck', stuckClass: 'pool_exit' }, 10);
  }
  // Immediately after 100 synchronous setVerdict calls, no sync write has blocked the thread
  assert.equal(existsSync(filePath), false, 'setVerdict defers disk I/O asynchronously instead of sync-writing per call');
  await cache.flush();
  assert.equal(existsSync(filePath), true, 'flush() persists atomically');
  const reopened = makeLineageCache({ filePath });
  assert.equal(reopened.getVerdict('k99').stuckClass, 'pool_exit');
});

test('P0-5e: makeReflectionTracking enforces t[2] asset filter so non-TAC notes are never tracked as TAC', async () => {
  const TAC = 'f0bbe868af10c6c67652a99709bf32048d1aa7194efe3e9a1ef1bde43f94762b';
  const OTHER = 'aa'.repeat(32);
  const txTac = '11'.repeat(32), txOther = '22'.repeat(32);
  const fakePool = { outpointKey: (txidLE, vout) => `${txidLE}:${vout}` };
  const keyTac = fakePool.outpointKey('0x' + rev(txTac), 0);
  const keyOther = fakePool.outpointKey('0x' + rev(txOther), 0);

  const tracking = makeReflectionTracking({
    base: 'https://api.example.invalid',
    pool: fakePool,
    asset: TAC,
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        height: 900000,
        liveTriples: [
          [keyTac, '0x' + '01'.repeat(32), '0x' + TAC, '0x' + '00'.repeat(32), 0],
          [keyOther, '0x' + '02'.repeat(32), '0x' + OTHER, '0x' + '00'.repeat(32), 0],
        ],
      }),
    }),
  });

  const m = await tracking([
    { txid: txTac, vout: 0, height: 899999 },
    { txid: txOther, vout: 0, height: 899999 },
  ]);
  assert.equal(m.get(`${txTac}:0`), 'tracked', 'matching TAC t[2] triple is tracked');
  assert.equal(m.get(`${txOther}:0`), 'untracked', 'non-TAC t[2] triple must NEVER be tracked as TAC');
});
