#!/usr/bin/env node
// The Bitcoin-to-Bitcoin swap desk (dapp/btcswap-desk.js). One process: it answers quotes, offers and the claim's two signing
// rounds over HTTP, and advances every open swap (checks the holder's lock, locks tracked TAC against it, reads t from the
// claim and opens the holder's lock, or refunds its own lock after its timelock).
//
//   BTCSWAP_DESK_KEY=<64 hex>        the desk's key: its Bitcoin wallet and the root of its swap seed. Env only.
//   BTCSWAP_DESK_CONFIG=<path>       the config file (README.md). Default ./btcswap-desk/config.json
//   BTCSWAP_DESK_ALERT_WEBHOOK=<url> optional: alerts are POSTed there as JSON as well as logged
//   node btcswap-desk/server.mjs [--dry-run]     (Node 22; run from the repository root)
//
// --dry-run answers /info and /quote and checks offers, but keeps its swaps in memory and advances none.

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { makeLineageCache, makeStuckIntake, parseOutpoint } from './lib/stuck-intake.mjs';
import { makeQuoteLedger, makeIntakeLedger, validateStuckConfig } from './lib/stuck-pricing.mjs';
import { buildRecycleTransfer, makeStuckRecycler, recyclableNotes, validateRecycleConfig } from './lib/stuck-recycler.mjs';
import { reverseKeyOf, makeReverseInventory } from '../fastbridge-lp/lib/reverse.mjs';

const DRY = process.argv.includes('--dry-run');
const cfgPath = resolve(process.env.BTCSWAP_DESK_CONFIG || 'btcswap-desk/config.json');
const C = JSON.parse(readFileSync(cfgPath, 'utf8'));
const keyHex = String(process.env.BTCSWAP_DESK_KEY || '').trim().replace(/^0x/, '');
if (!/^[0-9a-f]{64}$/i.test(keyHex)) { console.error('BTCSWAP_DESK_KEY must be 64 hex characters (set it in the environment)'); process.exit(1); }
const log = (o) => console.log(JSON.stringify({ ts: new Date().toISOString(), ...o }));

const { makeFileStorage } = await import('../fastbridge-lp/lib/storage.mjs');
const { makeFileStore, makeMemoryStore } = await import('../fastbridge-lp/lib/store.mjs');
const { makeHttpServer } = await import('../fastbridge-lp/lib/http.mjs');
const { loadTacit } = await import('../worker-relay/src/lib/btc-pool-transparent.js');
const { secp, sha256, keccak_256, hmac } = await import('../dapp/vendor/tacit-deps.min.js');
secp.etc.hmacSha256Sync = (k, ...m) => hmac(sha256, k, secp.etc.concatBytes(...m));
const { makeConfidentialPoolUx } = await import('../dapp/confidential-pool-ux.js');
const { setActiveNetwork } = await import('../dapp/confidential-deployments.js');
const { makeBtcWallet } = await import('../dapp/bitcoin-taproot-wallet.js');
const { makeAdaptorBtcTx, tacitKit } = await import('../dapp/adaptor-btc-tx.js');
const { makeEsploraBtcChain } = await import('../dapp/fastbridge-btc.js');
const { makeBtcSwapDesk } = await import('../dapp/btcswap-desk.js');
const { makeOwnNotes, makeReflectionTracking } = await import('../dapp/btcswap-notes.js');

const network = C.network || 'mainnet';
setActiveNetwork(network);
const key = Uint8Array.from(keyHex.match(/../g).map((x) => parseInt(x, 16)));
const seed = hmac(sha256, key, new TextEncoder().encode('tacit-btcswap-desk-seed'));
const data = resolve(C.dataDir || 'btcswap-desk/data');

const tacit = await loadTacit(network, { livePool: !!C.stuck });
// as in fastbridge-lp/server.mjs: the wallet module's checkpoints go to a file, and it is built with no location
globalThis.localStorage = makeFileStorage(resolve(data, 'wallet-cache.json'));
const savedLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
delete globalThis.location;
const { prims } = makeBtcWallet({ priv: key, hrp: network === 'mainnet' ? 'bc' : 'tb', fetchUtxos: async () => [], broadcastTx: async () => { throw new Error('not used'); }, fetchFeeRate: async () => 1 });
const builder = makeAdaptorBtcTx({ prims, kit: tacitKit(tacit) });
const ux = makeConfidentialPoolUx({ secp, keccak256: keccak_256, sha256, fetchImpl: (u, o) => fetch(u, o), network });
if (savedLocation) Object.defineProperty(globalThis, 'location', savedLocation);
const btc = makeEsploraBtcChain({
  bases: C.btcBases, tacit, prims, builder, pool: ux.pool, ethGetStorageAt: (to, slot, tag) => ux.rpc('eth_getStorageAt', [to, slot, tag]),
  poolAddress: C.poolAddress, binding: ux.chainBindingHex(), keccak256: keccak_256, secp,
});

const confs = (C.policy.confs || [['0', 1]]).map(([from, n]) => [BigInt(from), n]).sort((a, b) => (a[0] < b[0] ? -1 : 1));
const policy = {
  asset: C.asset, minAmount: BigInt(C.quote.minAmount), maxAmount: BigInt(C.quote.maxAmount), feeBps: C.quote.feeBps, flatFee: BigInt(C.quote.flatFee ?? 0), validSecs: C.quote.validSecs ?? 600,
  csvHolder: C.policy.csvHolder ?? 288, csvDesk: C.policy.csvDesk ?? 144, acceptWaitSecs: C.policy.acceptWaitSecs ?? 6 * 3600,
  minConfsFor: (v) => confs.reduce((n, [from, c]) => (BigInt(v) >= from ? c : n), confs[0][1]),
};
const alert = (o) => { log(o); if (process.env.BTCSWAP_DESK_ALERT_WEBHOOK) fetch(process.env.BTCSWAP_DESK_ALERT_WEBHOOK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(o) }).catch(() => {}); };
const now = () => Math.floor(Date.now() / 1000), inventory = makeOwnNotes({ btc, tacit, asset: C.asset });
const tracking = makeReflectionTracking({ base: C.apiBase || 'https://tacit-api.onrender.com', pool: ux.pool, asset: C.asset, network });
const ledgerStore = (name) => DRY ? makeMemoryStore() : makeFileStore(resolve(data, name), { strict: !!C.stuck });
const swaps = ledgerStore('swaps');
function stuckDesk() {
  const cfg = validateStuckConfig(C.stuck);
  if (!cfg.c0Outpoints?.length || cfg.c0Outpoints.some((op) => parseOutpoint(op).vout !== 0)) throw new Error('expected etch outpoint');
  const quoteLedger = makeQuoteLedger({ store: ledgerStore('stuck-quotes'), now }), intakeLedger = makeIntakeLedger({ store: ledgerStore('stuck-intake'), now });
  const cache = makeLineageCache({ filePath: DRY ? undefined : resolve(data, 'lineage-cache.json') });
  let tip = 0, until = 0;
  const fetchTx = async (id) => {
    const tx = await btc.fetchTx(id), h = tx?.status?.block_height;
    if (!tx?.status?.confirmed || !Number.isSafeInteger(h) || h <= 0) return null;
    if (now() >= until || h > tip) { tip = await btc.tip(); until = now() + 30; }
    return { ...tx, confirmations: tip - h + 1 };
  };
  async function fetchTxHex(id) {
    for (const base of C.btcBases) try {
      const r = await fetch(base.replace(/\/+$/, '') + '/tx/' + id + '/hex', { signal: AbortSignal.timeout(Math.ceil(cfg.timeBudgetMs / C.btcBases.length)) });
      if (r.ok) return (await r.text()).trim();
    } catch {} // Try the next explorer within the walk budget.
    throw Error('transaction unavailable');
  }
  const intake = makeStuckIntake({ ...cfg, asset: C.asset, fetchTx, fetchTxHex, tracking, cache });
  const isPaused = () => cfg.paused || process.env.BTCSWAP_DESK_PAUSED === '1' || existsSync(resolve(data, 'paused'));
  setInterval(() => quoteLedger.pruneExpired().catch(() => log({ level: 'warn', msg: 'quote cleanup failed' })), 60000).unref();
  const setup = { cfg, quoteLedger, intakeLedger, intake, isPaused };
  if (cfg.recycle === undefined) return setup;
  const rc = validateRecycleConfig(cfg.recycle), override = rc.reverseAddress && process.env.BTCSWAP_REVERSE_KEY;
  if (override && !/^[a-f0-9]{64}$/i.test(override)) throw new Error('Invalid reverse key');
  const priv = override ? Uint8Array.from(Buffer.from(override, 'hex')) : reverseKeyOf(key);
  const { prims: reverse } = makeBtcWallet({ priv, hrp: network === 'mainnet' ? 'bc' : 'tb' });
  if (reverse.wallet.address() === btc.address || (rc.reverseAddress && reverse.wallet.address() !== rc.reverseAddress)) throw new Error('Reverse wallet mismatch');
  if (DRY) return setup;
  // Only the reverse scanner reads the module wallet. The desk opens its own notes with explicit keys.
  if (rc.mode !== 'off') Object.assign(tacit.wallet, { priv, pub: reverse.wallet.pub });
  const halted = async () => isPaused() || !!(await intakeLedger.state()).pauseReason;
  setup.recycler = makeStuckRecycler({
    cfg: rc, store: ledgerStore('recycle'), now, intake, tracking, log, alert, isPaused: halted,
    inventory: { forget: inventory.forget, async notes() {
      return recyclableNotes(await swaps.list(), await inventory.notes());
    }, async confirmed(id, txid) {
      const { txid: prev, vout } = parseOutpoint(id);
      return await btc.outspend(prev, vout) === txid && (await btc.status(txid)).confirmations > 0;
    } },
    reverseInventory: makeReverseInventory({ tacit, asset: C.asset.replace(/^0x/, '') }),
    estimateFeeSats: async () => Math.ceil(750 * await btc.feeRate()),
    async preflight(note) {
      const reserved = new Set((await inventory.notes()).map((n) => n.txid + ':' + n.vout));
      const satsUtxos = (await btc.satsUtxos()).filter((u) => !reserved.has(u.txid + ':' + u.vout));
      const pair = buildRecycleTransfer({ btc, tacit, asset: C.asset, note, recipientPub: reverse.wallet.pub,
        feeRate: await btc.feeRate(), satsUtxos, maxMinerFeeSats: rc.maxMinerFeeSats });
      if (await btc.outspend(note.txid, note.vout) || await btc.crossLaneBlocked({ vin: [{}, note] }) || await halted()) {
        throw Object.assign(new Error('Recycle preflight failed'), { preflight: true, code: 'RECYCLE_PREFLIGHT' });
      }
      return pair;
    },
    async sendToReverse(note, stage, pair) {
      await stage(pair); await btc.broadcast(pair); return pair.revealTxid;
    },
  });
  return setup;
}
const stuck = C.stuck ? stuckDesk() : null;
const desk = makeBtcSwapDesk({
  seed, now, stuck, policy, btc, log, alert, inventory, tracking, store: swaps, quotes: ledgerStore('quotes'),
});

log({ level: 'info', msg: 'btc swap desk', network, dryRun: DRY, ...(!stuck && { bitcoinAddress: btc.address, deskPub: Buffer.from(prims.wallet.pub).toString('hex'), config: cfgPath, data }) });
desk.available().then((a) => log({ level: 'info', msg: 'tracked TAC on hand', units: String(a) })).catch((e) => log({ level: 'warn', msg: 'could not read the inventory', error: String(e.message || e) }));
let busy = false;
if (!DRY) setInterval(async () => {
  if (busy) return;
  try { busy = true; await desk.tick(); await stuck?.recycler?.step(); }
  catch (e) { log({ level: 'error', msg: 'tick failed', ...(!stuck && { error: String(e.message || e) }) }); }
  finally { busy = false; }
}, (C.tickSecs ?? 15) * 1000);
const server = makeHttpServer({
  handle: desk.handle, origins: C.origins || [], trustProxy: !!C.trustProxy, clientIp: C.clientIp || null, trustedProxies: C.trustedProxies ?? null, limits: stuck?.cfg.rateLimits,
  kindOf: (m, p) => stuck && p === '/stuck/quote' ? 'stuckQuote' : (stuck && p === '/stuck/accept') || p === '/offer' || /\/(nonce|sign)$/.test(p) ? 'offer' : 'default',
});
server.listen(C.port ?? 8788, C.host ?? '127.0.0.1', () => log({ level: 'info', msg: 'listening', port: C.port ?? 8788 }));
