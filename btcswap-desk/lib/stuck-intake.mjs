// One shallow read per transaction. The same walk runs over a fixture or over confirmed Esplora transactions.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { classifyConfidentialTx, extractInputs, extractTaprootEnvelope, inputFirstWitnessItem, makeBurnDepositKit, parseCxferEnvelopeFull, sigBindsAllOutputs, txOutputScript } from '../../dapp/burn-deposit-bitcoin.js';
import { makeBurnDepositTracer } from '../../dapp/burn-deposit-tracer.js';
import { makeBtcShieldedPool, T_BTC_SHIELD, T_BTC_SPEND } from '../../dapp/btc-shielded-pool.js';
import { keccak_256, secp, sha256 } from '../../dapp/vendor/tacit-deps.min.js';
import { rebuiltRawTx } from '../../worker/src/burndep-live-tracer.js';

export const MAX_NODES = 512;
const deps = { secp, sha256, keccak256: keccak_256 };
const { computeTxidInternal } = makeBurnDepositKit(deps);
const { trace } = makeBurnDepositTracer({ outpointKey: (id, v) => id + ':' + v });
const pool = makeBtcShieldedPool(deps);
const strip = (h) => h.replace(/^0x/, '').toLowerCase();
const rev = (h) => strip(h).match(/../g).reverse().join('');
export function parseOutpoint(outpoint) {
  const m = typeof outpoint === 'string' && /^([a-f0-9]{64}):(0|[1-9][0-9]{0,9})$/.exec(outpoint);
  if (!m || Number(m[2]) > 0xffffffff) throw Object.assign(new Error('expected txid:vout'), { code: 'INVALID_OUTPOINT', status: 400 });
  return { txid: m[1], vout: Number(m[2]) };
}

function inspect(raw) {
  const env = extractTaprootEnvelope(raw);
  if (!env) return { kind: 'funding' };
  const bytes = Buffer.from(strip(env), 'hex');
  if (bytes[0] === T_BTC_SPEND) {
    const { asset, exit } = pool.parseSpend(bytes, { full: true });
    return { kind: 'pool_exit', asset, outputs: exit ? [exit.exitVout] : [] };
  }
  if (bytes[0] === T_BTC_SHIELD) return { kind: 'pool_exit', asset: pool.parseShield(bytes).asset };
  const d = classifyConfidentialTx(raw);
  if (!d || d.vouts?.some((v) => txOutputScript(raw, v) == null)) throw Error('invalid envelope');
  return { kind: d.type === 'cxfer' && parseCxferEnvelopeFull(env) ? 'cxfer' : 'other_unprovable',
    asset: d.assetId, outputs: d.vouts, count: d.assetInputCount };
}

// Only deep, conclusive reads survive restart. Reading an entry moves it to the back of the LRU.
export function makeLineageCache({ filePath, maxTxEntries = 20000, maxVerdictEntries = 10000, unknownTtlMs = 30000, now = Date.now } = {}) {
  let tx = new Map(), verdicts = new Map();
  if (filePath) try {
    const saved = JSON.parse(readFileSync(filePath));
    if (saved.version === 3) [tx, verdicts] = [new Map(saved.tx.slice(-maxTxEntries)), new Map(saved.verdicts.slice(-maxVerdictEntries))];
  } catch {} // A torn cache is a miss.
  function touch(map, k, r = map.get(k), limit = Infinity) {
    if (!r) return;
    map.delete(k);
    if (r.until != null && now() >= r.until) return;
    map.set(k, r);
    if (map.size > limit) map.delete(map.keys().next().value);
    return r.value;
  }
  const entry = (value, stable) => ({ value, until: stable ? null : now() + unknownTtlMs });
  return {
    getTx: (k) => touch(tx, k), getVerdict: (k) => touch(verdicts, k),
    setTx: (k, v) => v.confirmations > 0 && touch(tx, k, entry(v, v.confirmations > 6), maxTxEntries),
    setVerdict(k, v, depth) {
      const stable = depth > 6 && v.status !== 'unknown';
      touch(verdicts, k, entry(v, stable), maxVerdictEntries);
      if (!filePath || !stable) return;
      const durable = (map) => [...map].filter(([, r]) => r.until == null);
      mkdirSync(dirname(filePath), { recursive: true });
      writeFileSync(filePath + '.tmp', JSON.stringify({ version: 3, tx: durable(tx), verdicts: durable(verdicts) }), { flush: true });
      renameSync(filePath + '.tmp', filePath);
    },
  };
}

export function makeStuckIntake({ fetchTx, fetchTxHex, tracking, c0Outpoints = [], asset, cache = makeLineageCache(),
  maxHops = 255, maxNodesFetched = MAX_NODES, timeBudgetMs = 8000, now = Date.now }) {
  const pending = new Map(), reads = new Map(), leaves = new Set(c0Outpoints), scope = [asset, maxHops, ...leaves, ''].join('|');
  function share(map, k, fn) {
    if (!map.has(k)) map.set(k, fn().finally(() => map.delete(k)));
    return map.get(k);
  }
  async function shallow(id) {
    const j = await fetchTx(id), confirmations = j?.confirmations ?? (j?.status?.confirmed ? 1 : 0);
    if (!Number.isSafeInteger(confirmations) || confirmations < 1 || j.status?.confirmed === false) throw Error('unconfirmed');
    const raw = rebuiltRawTx(j, id, (b) => sha256(sha256(b))) || j.hex || (await fetchTxHex(id)).trim();
    if (rev(computeTxidInternal(raw)) !== id) throw Error('wrong txid');
    const vins = extractInputs(raw).map((v) => rev(v.prevTxid) + ':' + v.prevVout);
    const tx = inspect(raw);
    if (tx.kind === 'cxfer') tx.binds = vins.map((_, i) => sigBindsAllOutputs(inputFirstWitnessItem(raw, i)));
    return cache.setTx(id, { ...tx, vins, confirmations });
  }
  async function classify(op, fresh) {
    const seen = new Map(), queue = [op], end = now() + timeBudgetMs;
    let timer, exit, other, depth = Infinity, readsLeft = maxNodesFetched;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(Error('timeout')), timeBudgetMs); });
    async function read(id) {
      let tx = cache.getTx(id);
      if (!tx && --readsLeft < 0) throw Error('node_budget');
      tx ||= await Promise.race([share(reads, id, () => shallow(id)), timeout]);
      if (now() >= end) throw Error('timeout');
      depth = Math.min(depth, tx.confirmations);
      return tx;
    }
    const finish = (status, reason, extra) => {
      const r = { status, reason, hopsTraced: seen.size, ...extra };
      cache.setVerdict(scope + op, r, depth); return r;
    };
    try {
      const tr = tracking && await Promise.race([tracking([parseOutpoint(op)]), timeout]);
      if (tr?.get(op) === 'tracked') return { status: 'clean', reason: 'reflection_tracked', hopsTraced: 0 };
      const cached = !fresh && cache.getVerdict(scope + op);
      if (cached) return cached;
      for (const key of queue) {
        if (leaves.has(key)) continue;
        const { txid, vout } = parseOutpoint(key), tx = await read(txid);
        if (asset && tx.asset && strip(tx.asset) !== strip(asset) || tx.outputs && !tx.outputs.includes(vout)) throw Error('invalid output');
        if (tx.kind === 'pool_exit') { exit ||= txid; continue; }
        if (tx.kind === 'other_unprovable') { other ||= txid; continue; }
        if (tx.kind !== 'cxfer') throw Error('unanchored input');
        if (seen.has(txid)) continue;
        const inputs = [], n = tx.count;
        seen.set(txid, { txid, inputs });
        // axfer declares its asset vins after the commit. A plain transfer can only skip leading funding.
        if (n != null && (!Number.isInteger(n) || n < 1 || n >= tx.vins.length)) throw Error('invalid asset count');
        for (let i = n == null ? 0 : 1; i < (n == null ? tx.vins.length : n + 1); i++) {
          const parent = tx.vins[i], p = parseOutpoint(parent);
          if (n == null && !inputs.length && !leaves.has(parent) && (await read(p.txid)).kind === 'funding') continue;
          if (!tx.binds[i]) other ||= txid;
          if (queue.length >= 4096) throw Error('node_budget');
          inputs.push({ prevTxid: p.txid, prevVout: p.vout }); queue.push(parent);
        }
        if (!inputs.length) throw Error('no asset inputs');
      }
      if (other) return finish('stuck', 'other_unprovable', { stuckClass: 'other_unprovable', exitTxid: other });
      if (exit) return finish('stuck', 'shielded_pool_exit_0x6d', { stuckClass: 'pool_exit', exitTxid: exit });
      if (seen.size > maxHops) return finish('stuck', 'history_exceeds_' + maxHops + '_transfers', { stuckClass: 'long_history' });
      if (!queue.some((k) => leaves.has(k))) throw Error('no supply leaf');
      if (!leaves.has(op)) trace({ noteOutpoint: op, leafOutpoints: c0Outpoints, getCxferByOutput: (k) => seen.get(k.slice(0, 64)) });
      return finish('clean', 'traced_to_etch');
    } catch (e) {
      return finish('unknown', ['timeout', 'node_budget', 'unconfirmed'].includes(e.message) ? e.message : 'unavailable_or_malformed');
    } finally { clearTimeout(timer); }
  }
  return { classifyNote(op, { fresh = false } = {}) {
    parseOutpoint(op); return share(pending, fresh + op, () => classify(op, fresh));
  } };
}
