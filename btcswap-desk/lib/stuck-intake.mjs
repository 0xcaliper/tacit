// One shallow read per transaction. The same walk runs over a fixture or over confirmed Esplora transactions.
import { readFileSync } from 'node:fs';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { classifyConfidentialTx, extractInputs, inputFirstWitnessItem, makeBurnDepositKit, parseCxferEnvelopeFull, readVarint, sigBindsAllOutputs, txOutputScript } from '../../dapp/burn-deposit-bitcoin.js';
import { makeBurnDepositTracer } from '../../dapp/burn-deposit-tracer.js';
import { makeBtcShieldedPool, T_BTC_SHIELD, T_BTC_SPEND } from '../../dapp/btc-shielded-pool.js';
import { keccak_256, secp, sha256 } from '../../dapp/vendor/tacit-deps.min.js';
import { rebuiltRawTx } from '../../worker/src/burndep-live-tracer.js';

export const MAX_NODES = 512;
const FRAME = [0x54, 0x41, 0x43, 0x49, 0x54, 0x01];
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

function decodeEnvelopeScript(script) {
  if (!script || script.length < 36) return null;
  let sp = 0;
  if (script[sp] !== 32) return null; sp += 33;
  if (sp >= script.length || script[sp] !== 0xac) return null; sp += 1;
  if (sp + 1 >= script.length || script[sp] !== 0x00 || script[sp + 1] !== 0x63) return null; sp += 2;
  const chunks = [];
  while (sp < script.length) {
    if (script[sp] === 0x68) break;
    const op = script[sp]; sp += 1;
    let ln;
    if (op >= 1 && op <= 75) ln = op;
    else if (op === 0x4c) { if (sp >= script.length) return null; ln = script[sp++]; }
    else if (op === 0x4d) { if (sp + 1 >= script.length) return null; ln = script[sp] | (script[sp + 1] << 8); sp += 2; }
    else if (op === 0x4e) { if (sp + 3 >= script.length) return null; ln = (script[sp] | (script[sp + 1] << 8) | (script[sp + 2] << 16) | (script[sp + 3] * 0x1000000)) >>> 0; sp += 4; }
    else return null;
    if (sp + ln > script.length) return null;
    chunks.push(script.subarray(sp, sp + ln)); sp += ln;
  }
  const payload = Buffer.concat(chunks);
  if (payload.length <= 6 || !FRAME.every((b, i) => payload[i] === b)) return null;
  return payload.subarray(6);
}

function extractAllTaprootEnvelopes(txHex) {
  const tx = Buffer.from(strip(txHex), 'hex');
  if (tx.length < 6 || tx[4] !== 0x00 || tx[5] !== 0x01) return [];
  let pos = 6;
  let r = readVarint(tx, pos); if (!r) return []; const inCount = r[0]; if (inCount === 0) return []; pos += r[1];
  for (let i = 0; i < inCount; i++) { pos += 36; r = readVarint(tx, pos); if (!r) return []; pos += r[1] + r[0] + 4; }
  r = readVarint(tx, pos); if (!r) return []; const outCount = r[0]; pos += r[1];
  for (let i = 0; i < outCount; i++) { pos += 8; r = readVarint(tx, pos); if (!r) return []; pos += r[1] + r[0]; }
  const envs = [];
  for (let i = 0; i < inCount; i++) {
    r = readVarint(tx, pos); if (!r) return envs; const wc = r[0]; pos += r[1];
    let env = null;
    for (let j = 0; j < wc; j++) {
      r = readVarint(tx, pos); if (!r) return envs; const len = r[0]; pos += r[1];
      if (pos + len > tx.length) return envs;
      if (wc >= 2 && j === 1) env = decodeEnvelopeScript(tx.subarray(pos, pos + len));
      pos += len;
    }
    envs.push(env);
  }
  return envs;
}

function inspect(raw) {
  const envs = extractAllTaprootEnvelopes(raw);
  const env0 = envs[0] || null;
  if (env0 && env0[0] === T_BTC_SHIELD) {
    // 0x6c shields transparent notes into the pool and produces no transparent TAC output notes.
    return { kind: 'pool_shield', asset: pool.parseShield(env0).asset, outputs: [] };
  }
  if (!env0 || env0[0] === T_BTC_SPEND) {
    const spends = envs.filter((b) => b && b[0] === T_BTC_SPEND);
    if (spends.length) {
      const outputs = [], exitAssets = {};
      for (const bytes of spends) {
        const { asset, exit } = pool.parseSpend(bytes, { full: true });
        if (exit) {
          if (txOutputScript(raw, exit.exitVout) == null) throw Error('invalid envelope');
          outputs.push(exit.exitVout);
          exitAssets[exit.exitVout] = strip(asset);
        }
      }
      const uniqAssets = new Set(Object.values(exitAssets));
      return { kind: 'pool_exit', asset: uniqAssets.size === 1 ? [...uniqAssets][0] : null, outputs, exitAssets };
    }
    if (!env0) return { kind: 'funding' };
  }
  const env = '0x' + env0.toString('hex');
  const d = classifyConfidentialTx(raw);
  if (!d || d.vouts?.some((v) => txOutputScript(raw, v) == null)) throw Error('invalid envelope');
  return { kind: d.type === 'cxfer' && parseCxferEnvelopeFull(env) ? 'cxfer' : 'other_unprovable',
    opcode: d.opcode, asset: d.assetId, outputs: d.vouts, count: d.assetInputCount };
}

// Only deep, conclusive reads survive restart. Reading an entry moves it to the back of the LRU.
// Disk persistence is asynchronous, serialized, and debounced so deep walks never block the event loop.
export function makeLineageCache({ filePath, maxTxEntries = 20000, maxVerdictEntries = 10000, unknownTtlMs = 30000, persistDebounceMs = 250, now = Date.now } = {}) {
  let tx = new Map(), verdicts = new Map();
  let dirty = false, writing = null, timer = null, lastPersistAt = 0, seq = 0;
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
  async function writeOnce() {
    if (!filePath || !dirty) return;
    dirty = false;
    const durable = (map) => [...map].filter(([, r]) => r.until == null);
    const payload = JSON.stringify({ version: 3, tx: durable(tx), verdicts: durable(verdicts) });
    const tmp = `${filePath}.tmp.${process.pid}.${++seq}`;
    try {
      await mkdir(dirname(filePath), { recursive: true });
      await writeFile(tmp, payload);
      await rename(tmp, filePath);
      lastPersistAt = Date.now();
    } catch {
      dirty = true;
      await unlink(tmp).catch(() => {});
    }
  }
  function flush() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!filePath) return Promise.resolve();
    const run = async () => { while (dirty) await writeOnce(); };
    writing = (writing || Promise.resolve()).then(run, run);
    const p = writing;
    p.finally(() => { if (writing === p) writing = null; });
    return p;
  }
  function schedule() {
    if (!filePath || !dirty || timer) return;
    timer = setTimeout(() => { timer = null; flush().catch(() => {}); }, persistDebounceMs);
    timer.unref?.();
  }
  async function persist() {
    if (!filePath || !dirty) return;
    if (lastPersistAt === 0 || Date.now() - lastPersistAt >= persistDebounceMs) await flush();
    else schedule();
  }
  return {
    getTx: (k) => touch(tx, k), getVerdict: (k) => touch(verdicts, k),
    setTx: (k, v) => v.confirmations > 0 && touch(tx, k, entry(v, v.confirmations > 6), maxTxEntries),
    setVerdict(k, v, depth) {
      const stable = depth > 6 && v.status !== 'unknown';
      touch(verdicts, k, entry(v, stable), maxVerdictEntries);
      if (!filePath || !stable) return;
      dirty = true;
      schedule();
    },
    persist,
    flush,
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
    const finish = async (status, reason, extra) => {
      const r = { status, reason, hopsTraced: seen.size, ...extra };
      cache.setVerdict(scope + op, r, depth);
      if (depth > 6 && status !== 'unknown') await cache.persist?.();
      return r;
    };
    try {
      const tr = tracking && await Promise.race([tracking([parseOutpoint(op)]), timeout]);
      if (tr?.get(op) === 'tracked') return { status: 'clean', reason: 'reflection_tracked', hopsTraced: 0 };
      const cached = !fresh && cache.getVerdict(scope + op);
      if (cached) return cached;
      for (const key of queue) {
        if (leaves.has(key)) continue;
        const { txid, vout } = parseOutpoint(key), tx = await read(txid);
        const outAsset = tx.exitAssets?.[vout] ?? tx.asset;
        if (asset && outAsset && strip(outAsset) !== strip(asset) || tx.outputs && !tx.outputs.includes(vout)) throw Error('invalid output');
        if (tx.kind === 'pool_exit') { exit ||= txid; continue; }
        if (tx.kind === 'other_unprovable') { other ||= txid; continue; }
        if (tx.kind !== 'cxfer') throw Error('unanchored input');
        if (seen.has(txid)) continue;
        const inputs = [], n = tx.count;
        // Per reflect.rs: destination-binding check applies to pure cxfer (0x22/0x23), not axfer (0x26/0x3c).
        const requiresBind = tx.opcode === 0x22 || tx.opcode === 0x23 || (tx.opcode == null && n == null);
        seen.set(txid, { txid, inputs });
        // axfer declares its asset vins after the commit. A plain transfer can only skip leading funding.
        if (n != null && (!Number.isInteger(n) || n < 1 || n >= tx.vins.length)) throw Error('invalid asset count');
        for (let i = n == null ? 0 : 1; i < (n == null ? tx.vins.length : n + 1); i++) {
          const parent = tx.vins[i], p = parseOutpoint(parent);
          if (n == null && !inputs.length && !leaves.has(parent) && (await read(p.txid)).kind === 'funding') continue;
          if (requiresBind && !tx.binds[i]) other ||= txid;
          if (queue.length >= 4096) throw Error('node_budget');
          inputs.push({ prevTxid: p.txid, prevVout: p.vout }); queue.push(parent);
        }
        if (!inputs.length) throw Error('no asset inputs');
      }
      if (other) return await finish('stuck', 'other_unprovable', { stuckClass: 'other_unprovable', exitTxid: other });
      if (exit) return await finish('stuck', 'shielded_pool_exit_0x6d', { stuckClass: 'pool_exit', exitTxid: exit });
      if (seen.size > maxHops) return await finish('stuck', 'history_exceeds_' + maxHops + '_transfers', { stuckClass: 'long_history' });
      if (!queue.some((k) => leaves.has(k))) throw Error('no supply leaf');
      if (!leaves.has(op)) trace({ noteOutpoint: op, leafOutpoints: c0Outpoints, getCxferByOutput: (k) => seen.get(k.slice(0, 64)) });
      return await finish('clean', 'traced_to_etch');
    } catch (e) {
      return await finish('unknown', ['timeout', 'node_budget', 'unconfirmed'].includes(e.message) ? e.message : 'unavailable_or_malformed');
    } finally { clearTimeout(timer); }
  }
  return { classifyNote(op, { fresh = false } = {}) {
    parseOutpoint(op); return share(pending, fresh + op, () => classify(op, fresh));
  } };
}
